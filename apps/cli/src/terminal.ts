import { basename } from "node:path";
import { clearScreenDown, moveCursor } from "node:readline";

import type { LocalSessionState } from "@repo/local-agent-runtime/bridge";

import {
  CombinedAutocompleteProvider,
  Container,
  getNativeClipboard,
  Input,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  ProcessTerminal,
  Spacer,
  Text,
  TuiMainScreen,
  TuiAltScreen,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type NativeClipboard,
  type TerminalColors,
  type TerminalColorScheme,
} from "#tui";

import { createChatViewport } from "./chat-viewport";
import { Clipboard } from "./clipboard";
import { draftParts, isImage } from "./composer";
import { Choices, contextLabel, statusLine, type Picker } from "./controls";
import { MessageEditor } from "./editor";
import { editInExternalEditor } from "./external-editor";
import { messageText, safeText } from "./output";
import { SessionSelector, type SessionMenu } from "./session-selector";
import { commands, type Cycle } from "./settings";
import { accent, bold, failure, muted, selection, warning } from "./theme";
import { Transcript } from "./transcript";

const commandColumn = Math.max(...commands.map(({ name }) => name.length)) + 3;
const fullMenu = commandColumn + Math.max(...commands.map(({ description }) => visibleWidth(description)));

export class Terminal {
  private readonly clipboard = new Clipboard();
  private paste?: Promise<unknown>;
  private exitHint?: NodeJS.Timeout;
  private readonly device = new ProcessTerminal();
  private readonly layout: Component;
  private savedMain?: ReturnType<TuiMainScreen["captureRenderState"]>;
  private screen: TuiMainScreen | TuiAltScreen;
  private readonly details = new Container();
  private external?: AbortController;
  private reported?: LocalSessionState["status"];
  private workspace?: string | null;
  readonly transcript = new Transcript(
    () => this.screen.requestRender(),
    () => this.screen instanceof TuiAltScreen,
  );
  private readonly files = new Text("", 0, 0);
  private readonly controls = new Container();
  private readonly editor: MessageEditor;
  private active: Component;
  private started = false;
  interaction?: string;
  onIdle?: () => void;
  onCycle?: (action: Cycle) => void;
  models = new Map<string, string>();
  private snapshot?: LocalSessionState;
  private pending: LocalSessionState["pendingInputs"] = [];

  constructor(
    private readonly submit: (line: string) => void,
    private readonly quit: () => void,
    private readonly getClipboard: () => NativeClipboard | undefined = getNativeClipboard,
    fullscreen = true,
  ) {
    this.screen = this.createScreen(fullscreen);
    this.editor = new MessageEditor(
      this.screen,
      { borderColor: muted, selectList: selection },
      {
        paddingX: 2,
        autocompleteMaxVisible: commands.length,
      },
    );

    this.active = this.editor;
    const document = new Container();
    document.addChild({
      invalidate() {},
      render: (width) => {
        const title = bold("Baymax") + muted("  ·  本地助手");
        const lines = [visibleWidth(title) <= width ? title : bold(truncateToWidth("Baymax", width, ""))];
        if (this.workspace) {
          const label = width >= 12 ? muted("项目  ") : "";
          const indent = visibleWidth(label);
          const path = wrapTextWithAnsi(safeText(this.workspace), Math.max(1, width - indent));
          lines.push(...path.map((line, index) => (index ? " ".repeat(indent) : label) + line));
        }
        return lines;
      },
    });
    document.addChild(this.transcript);
    document.addChild(this.details);
    const pendingMessages: Component = {
      invalidate() {},
      render: (width) =>
        this.pending.map((input) => {
          const text = input.parts ? messageText(input.parts) : input.text;
          return truncateToWidth(warning("待投递  ") + safeText(text).replace(/\s+/g, " "), width, "…");
        }),
    };
    const footer = new Text("", 0, 0);
    const hints: Component = {
      invalidate: () => footer.invalidate(),
      render: (width) => {
        footer.setText(this.help(width));
        return footer.render(width);
      },
    };
    for (const item of [document, pendingMessages, this.controls, hints]) this.screen.addChild(item);
    const viewport = createChatViewport({ document, pendingMessages, editor: this.controls, footer: hints });
    this.layout = viewport.root;
    this.transcript.onExpand = (width) => {
      const view = viewport.transcript;
      // Pin the clicked row only when expanding would move the viewport.
      if (view.isFollowingEnd && (view.scrollTop > 0 || document.render(width).length > view.viewportHeight))
        view.scrollTo(view.scrollTop, { disableFollow: true });
    };
    if (this.screen instanceof TuiAltScreen) this.screen.setLayoutRoot(this.layout);
    const provider = new CombinedAutocompleteProvider(commands, process.cwd());
    this.editor.setAutocompleteProvider({
      getSuggestions: async (lines, row, col, options) => {
        // File references are deliberate edits. Never complete a path into an attachment.
        if (row !== 0 || lines.length !== 1 || col !== lines[0]!.length || !/^\/[a-z]*$/i.test(lines[0]!)) return null;
        const result = await provider.getSuggestions(lines, row, col, options);
        if (!result) return null;
        const { terminal } = this.screen;
        const editor = this.editor;
        editor.setAutocompleteMaxVisible(terminal.rows - 6);
        return {
          prefix: result.prefix,
          items: result.items
            .filter((item) => item.value.startsWith(result.prefix.slice(1).toLowerCase()))
            .map(({ value }) => {
              const command = commands.find((item) => item.name === value)!;
              return {
                value,
                get label() {
                  const width = terminal.columns - 2 * editor.getPaddingX() - 4;
                  const name = "/" + value;
                  if (width < commandColumn + visibleWidth(command.short)) return name;
                  return name.padEnd(commandColumn) + muted(width < fullMenu ? command.short : command.description);
                },
              };
            }),
        };
      },
      shouldTriggerFileCompletion: () => false,
      applyCompletion: provider.applyCompletion.bind(provider),
    });
    this.editor.onChange = () => {
      this.clearExitHint();
      const text = this.editor.getExpandedText();
      try {
        const files = text.includes("@") ? draftParts(text).filter((part) => part.type === "file") : [];
        this.editor.disableSubmit = false;
        const names = files.filter(({ path }) => !isImage(path)).map(({ path }) => safeText(basename(path)));
        this.files.setText(files.length ? accent([files.length + " 个附件", ...names].join("  ·  ")) : "");
      } catch (error) {
        this.editor.disableSubmit = true;
        this.files.setText(failure(safeText(error instanceof Error ? error.message : "附件路径无效")));
      }
      this.refresh();
    };
    this.editor.onSubmit = (text) => {
      if (text === "/") {
        this.editor.handleInput("/");
        return;
      }
      if (text) {
        this.editor.addToHistory(text);
        submit(text);
      }
    };
    this.editor.onPaste = () => {
      if (!this.paste) void this.pasteClipboard();
    };

    this.screen.addInputListener(this.handleKey);
  }
  private startScreen() {
    const screen = this.screen;
    screen.start();
    const palette = this.transcript.toolPalette;
    if (!palette.enabled) return;
    const query = (scheme?: TerminalColorScheme) => {
      const apply = (colors: TerminalColors) => {
        if (this.started && !this.external && this.screen === screen && palette.update(colors, scheme))
          screen.requestRender();
      };
      void screen.queryTerminalColors({ timeoutMs: 100, onLateReply: apply }).then(apply, () => apply({}));
    };
    this.unsubscribeTheme = screen.onTerminalColorSchemeChange(query);
    screen.setTerminalColorSchemeNotifications(true);
    query();
  }
  private unsubscribeTheme?: () => void;
  private stopScreen(preserveScreen = false) {
    if (this.unsubscribeTheme) {
      this.unsubscribeTheme();
      this.unsubscribeTheme = undefined;
      this.screen.setTerminalColorSchemeNotifications(false);
    }
    this.screen.stop({ preserveScreen });
  }
  private createScreen(fullscreen: boolean) {
    const terminal = this.device;
    return fullscreen
      ? new TuiAltScreen(terminal, false, undefined, {
          scrollToEndIndicator: () => "↓ 回到底部",
          copyOnSelect: false,
          copySelection: async (text) => {
            try {
              await this.writeClipboard(text);
              return true;
            } catch {
              return "复制失败";
            }
          },
        })
      : new TuiMainScreen(terminal);
  }
  get fullscreen() {
    return this.screen instanceof TuiAltScreen;
  }
  private switchScreen() {
    const previous = this.screen;
    const components = [...previous.children];
    const focus = previous.getFocusedComponent();
    const next = this.createScreen(!this.fullscreen);
    if (previous instanceof TuiMainScreen) this.savedMain = previous.captureRenderState();
    this.stopScreen(true);
    previous.setFocus(null);
    previous.clear();
    if (previous instanceof TuiAltScreen) previous.setLayoutRoot(undefined);
    this.screen = next;
    this.editor.bindScreen(next);
    for (const component of components) next.addChild(component);
    if (next instanceof TuiAltScreen) next.setLayoutRoot(this.layout);
    else if (this.savedMain) next.restoreRenderState(this.savedMain);
    next.addInputListener(this.handleKey);
    next.invalidate();
    next.setFocus(focus);
    this.startScreen();
    if (this.reported === "running") this.device.setProgress(true);
  }
  private readonly handleKey = (data: string) => {
    if (isKeyRelease(data)) return;
    if (matchesKey(data, "ctrl+c")) {
      if (!isKeyRepeat(data)) {
        if (this.active !== this.editor || this.exitHint) this.quit();
        else {
          this.paste = undefined;
          this.editor.setText("");
          this.exitHint = setTimeout(() => {
            this.clearExitHint();
          }, 500);
          this.exitHint.unref();
          this.refresh();
        }
      }
      return { consume: true };
    }
    this.clearExitHint();
    if (this.active !== this.editor) return;
    if (matchesKey(data, "ctrl+d") && !this.editor.getText() && !this.paste) {
      if (!isKeyRepeat(data)) this.quit();
      return { consume: true };
    }
    if (this.paste && matchesKey(data, "enter")) return { consume: true };
    if (
      this.onCycle &&
      !this.editor.isShowingAutocomplete() &&
      (matchesKey(data, "ctrl+p") || matchesKey(data, "ctrl+shift+p") || matchesKey(data, "shift+tab"))
    ) {
      if (!isKeyRepeat(data) && !this.paste)
        this.onCycle(matchesKey(data, "shift+tab") ? "effort" : matchesKey(data, "ctrl+p") ? "next" : "previous");
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+l")) {
      if (!isKeyRepeat(data) && !this.paste) this.submit("/model");
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+o")) {
      if (!isKeyRepeat(data)) this.transcript.toggleTools();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+x")) {
      if (!isKeyRepeat(data)) void this.copyReply();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+g")) {
      if (!isKeyRepeat(data) && !this.paste) void this.editExternally();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+t")) {
      if (!isKeyRepeat(data)) this.transcript.toggleThinking();
      return { consume: true };
    }
    return undefined;
  };
  private clearExitHint() {
    if (!this.exitHint) return;
    clearTimeout(this.exitHint);
    this.exitHint = undefined;
    this.refresh();
  }
  private async writeClipboard(text: string) {
    const clipboard = this.getClipboard();
    if (!clipboard?.setText) throw new Error("无法写入剪贴板");
    await clipboard.setText(text);
  }
  private async copyReply() {
    const text = this.transcript.lastReply;
    try {
      if (this.screen instanceof TuiAltScreen && this.screen.hasActiveSelection()) {
        await this.screen.copyActiveSelectionToClipboard();
        return;
      }
      if (!text) throw new Error("暂无可复制的回复");
      await this.writeClipboard(text);
      this.transcript.notice("已复制最近回复");
    } catch (error) {
      this.transcript.error(error instanceof Error ? error.message : "复制失败");
    }
  }
  command(text: string) {
    if (text === "/fullscreen") this.switchScreen();
    else if (text === "/copy") void this.copyReply();
    else if (text === "/context" && this.snapshot) this.transcript.notice(contextLabel(this.snapshot, true));
    else if (text === "/hotkeys")
      this.transcript.notice(
        [
          "Enter 发送或追加   Ctrl+J 换行   ↑↓ 历史",
          "Ctrl+L 选择模型   Ctrl+P 下一个模型   Ctrl+Shift+P 上一个模型",
          "Shift+Tab 切换推理强度   /resume 切换会话   /fullscreen 切换全屏",
          "Ctrl+V 粘贴   Ctrl+G 外部编辑   Ctrl+X 复制",
          "Ctrl+A/E 行首/末   Ctrl+U/K 删除至行首/末   Ctrl+Y 恢复   Ctrl+- 撤销",
          "Ctrl+O 展开或收起全部执行过程与工具详情   Ctrl+T 思考",
          "Ctrl+C 清空，连按退出   Ctrl+D 向前删除，空稿退出",
          this.screen instanceof TuiAltScreen
            ? "点击执行过程可单独展开或收起   Ctrl+Shift+F 搜索   Ctrl+Shift+↑↓ 跳转   PageUp/PageDown 翻页   Ctrl+End 到底部"
            : "",
        ].join("\n"),
      );
    else return false;
    return true;
  }
  private async editExternally() {
    if (!this.started || this.external) return;
    const controller = (this.external = new AbortController());
    const content = this.editor.getExpandedText();
    this.report();
    this.stopScreen();
    const result = await editInExternalEditor({
      command: process.env.VISUAL || process.env.EDITOR || "nano",
      content,
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    this.external = undefined;
    if (result.status === "complete") {
      const text = safeText(result.content.replace(/\r\n?/g, "\n"));
      if (text !== content) this.editor.setText(text);
    } else this.transcript.error(result.message);
    this.startScreen();
    this.report(this.snapshot?.status);
  }
  private report(status?: LocalSessionState["status"]) {
    if (this.reported === status) return;
    const previous = this.reported;
    this.reported = status;
    const terminal = this.screen.terminal;
    if (previous === "running" || status === "running") terminal.setProgress(status === "running");
    this.editor.setStatus(this.screen, status === "running" || status === "waiting" ? status : undefined);
    terminal.setProgramStatus({
      app: "baymax",
      state: !status
        ? "clear"
        : status === "running"
          ? "working"
          : status === "waiting"
            ? "blocked"
            : status === "error"
              ? "error"
              : status === "idle" && previous
                ? "done"
                : "idle",
    });
  }
  private async pasteClipboard() {
    const paste = this.clipboard.read(this.getClipboard());
    this.paste = paste;
    try {
      const value = await paste;
      if (this.paste !== paste) return;
      if (value.files) this.editor.insertFiles(value.files);
      else if (value.image) this.editor.insertFiles([this.clipboard.save(value.image)]);
      else this.editor.paste(value.text);
    } catch (error) {
      if (this.paste !== paste) return;
      this.files.setText(failure("! " + safeText(error instanceof Error ? error.message : "无法读取剪贴板")));
      this.refresh();
    } finally {
      if (this.paste === paste) {
        this.paste = undefined;
        this.refresh();
      }
    }
  }
  get accountPrompt() {
    return this.screen.terminal.columns < 32 ? "平台账号 " : "Baymax  ·  平台账号  ";
  }
  get passwordPrompt() {
    return this.screen.terminal.columns < 22 ? "密码（隐藏） " : "密码（输入时不显示） ";
  }
  clearAccount(line: string) {
    const rows = Math.floor(visibleWidth(line) / this.screen.terminal.columns) + 1;
    moveCursor(process.stderr, 0, -rows);
    clearScreenDown(process.stderr);
  }
  start(workspace: string | null) {
    if (this.started) return;
    this.started = true;
    process.stdin.on("end", this.quit);
    process.on("exit", this.close);
    process.on("SIGTERM", this.quit);
    this.workspace = workspace;
    this.loading("正在登录…");
    this.startScreen();
  }
  loading(message: string) {
    this.focus(new Text(muted(message), 0, 1));
  }
  leaveSession() {
    this.snapshot = undefined;
    this.close();
  }
  close = () => {
    this.paste = undefined;
    this.clearExitHint();
    this.clipboard.close();
    if (!this.started) return;
    this.started = false;
    this.report();
    this.external?.abort();
    process.stdin.off("end", this.quit);
    process.off("exit", this.close);
    process.off("SIGTERM", this.quit);
    if (this.active instanceof SessionSelector) this.active.dispose();
    this.controls.clear();
    this.details.clear();
    this.controls.addChild(new Spacer());
    this.active = this.controls;
    if (!this.external) {
      this.screen.renderNow();
      this.stopScreen();
    }
    if (this.snapshot) process.stderr.write(muted("继续对话  ") + "baymax resume " + safeText(this.snapshot.id) + "\n");
  };
  get busy() {
    return this.active !== this.editor;
  }
  turnStart(metadata?: unknown) {
    const start =
      metadata && typeof metadata === "object" && "startedAt" in metadata && typeof metadata.startedAt === "string"
        ? Date.parse(metadata.startedAt)
        : NaN;
    this.editor.setTurnStart(Number.isFinite(start) ? start : undefined);
    this.refresh();
  }
  update(snapshot: LocalSessionState) {
    if (this.snapshot?.turnId !== snapshot.turnId || (snapshot.status !== "running" && snapshot.status !== "waiting"))
      this.editor.setTurnStart();
    if (!this.snapshot) this.dismiss();
    this.workspace = snapshot.workspace;
    this.snapshot = snapshot;
    if (this.started && !this.external) this.report(snapshot.status);
    this.pending = snapshot.pendingInputs.filter((input) => input.state === "accepted");
    this.editor.placeholder =
      snapshot.status === "running" || snapshot.status === "waiting" ? "输入补充说明" : "输入消息，或拖入文件";
    this.refresh();
  }
  delivered(id: string, text: string) {
    this.pending = this.pending.filter((input) => input.id !== id);
    this.transcript.supplement(text);
  }
  private focus(control: Component, title?: string, prompt?: string, detail?: string) {
    this.paste = undefined;
    this.clearExitHint();
    if (this.active instanceof SessionSelector) this.active.dispose();
    this.controls.clear();
    this.details.clear();
    if (title) {
      this.controls.addChild(new Spacer());
      this.controls.addChild(new Text(bold(safeText(title)), 0, 0));
    }
    if (prompt) this.controls.addChild(new Text(warning("? " + safeText(prompt)), 0, 0));
    if (detail) this.details.addChild(new Text(safeText(detail), 0, 0));
    if (control === this.editor) this.controls.addChild(this.files);
    this.controls.addChild(control);
    this.active = control;
    this.screen.setFocus(control);
    this.refresh();
  }
  dismiss() {
    this.interaction = undefined;
    this.focus(this.editor);
  }
  private finish(action?: () => void) {
    const interaction = this.interaction;
    this.dismiss();
    action?.();
    if (this.busy) this.interaction = interaction;
    else this.onIdle?.();
  }
  selectSession(menu: SessionMenu) {
    const list = new SessionSelector(
      { ...menu, choose: (id) => this.finish(() => menu.choose(id)), cancel: () => this.finish(menu.cancel) },
      () => this.screen.terminal.rows,
      () => this.refresh(),
    );
    this.focus(list, "恢复会话");
  }
  select(picker: Picker) {
    const list = new Choices(picker, () => this.screen.terminal.rows);
    list.onSelect = (index) => {
      this.finish(() => picker.choose(index));
    };
    list.onCancel = () => this.finish(picker.cancel);
    this.focus(list, picker.title, picker.prompt, picker.detail);
  }
  ask(title: string, submit: (value: string) => void, prompt?: string) {
    const input = new Input({ prompt: "› " });
    input.onSubmit = (value) => {
      if (!value.trim()) return;
      this.finish(() => submit(value.trim()));
    };
    input.onEscape = () => this.finish();
    this.focus(input, title, prompt);
  }
  restore(text: string, error: string) {
    if (!this.editor.getText() && !/^\/(?:stop|steer|model)$/.test(text)) this.editor.setText(text);
    this.files.setText(failure("! " + safeText(error)));
    this.refresh();
  }
  private help(width: number) {
    const back = this.interaction ? "暂缓" : "返回";
    const elapsed = this.interaction && this.editor.elapsed ? "  ·  " + this.editor.elapsed : "";
    if (this.active instanceof SessionSelector) return muted(this.active.hint);
    if (this.active instanceof Choices) {
      const cancel = this.active.picker.cancel ? "退出" : back;
      const hint = "↑↓ 或数字选择" + "   Enter 确认   Esc " + cancel;
      const label = visibleWidth(hint + elapsed) <= width ? hint : "↑↓选 Enter确认 Esc" + cancel;
      return muted(visibleWidth(label + elapsed) <= width ? label + elapsed : label);
    }
    if (this.active instanceof Input) return muted("Enter 提交  Esc " + back + elapsed);
    if (this.active !== this.editor) return "";
    if (this.editor.isShowingAutocomplete())
      return muted(width >= 41 ? "↑↓ 选择   Tab 补全   Enter 执行   Esc 收起" : "↑↓选 Tab补全 Enter执行");
    const state = this.snapshot;
    if (!state) return "";
    const status = statusLine(state, this.models.get(state.providerId) || state.providerId, width);
    const hint = this.exitHint
      ? "再按 Ctrl+C 退出"
      : this.paste
        ? "正在粘贴，请稍后按 Enter 发送"
        : state.status === "waiting"
          ? "/respond 继续处理  /stop 停止"
          : state.status === "running"
            ? "Enter 追加指令  /stop 停止"
            : width >= 58
              ? "Enter 发送   Ctrl+J 换行   Ctrl+V 粘贴图片   / 查看命令"
              : width >= 38
                ? "Enter 发送   Ctrl+V 粘图   / 查看命令"
                : "Enter 发送  / 命令";
    return status + "\n" + muted(hint);
  }
  refresh() {
    this.screen.requestRender();
  }
}
