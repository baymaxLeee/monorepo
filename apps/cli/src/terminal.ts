import { basename } from "node:path";

import {
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Input,
  matchesKey,
  ProcessTerminal,
  SelectList,
  Text,
  TuiMainScreen,
  type Component,
} from "#tui";

import { draftParts, pastedText } from "./composer";
import { safeText } from "./output";
import { commands } from "./settings";
import { accent, failure, muted, selection } from "./theme";
import { Transcript } from "./transcript";

interface Picker {
  title: string;
  items: readonly { label: string; detail?: string }[];
  selected: number;
  choose(index: number): void;
  cancel?(): void;
}

export class Terminal {
  private readonly screen = new TuiMainScreen(new ProcessTerminal());
  readonly transcript = new Transcript(() => this.screen.requestRender());
  private readonly files = new Text("", 0, 0);
  private readonly controls = new Container();
  private readonly editor = new Editor(
    this.screen,
    { borderColor: muted, selectList: selection },
    {
      paddingX: 1,
      autocompleteMaxVisible: commands.length,
    },
  );
  private active: Component = this.editor;
  private optionCount = 0;
  private started = false;
  interaction?: string;
  onIdle?: () => void;
  status = "";
  running = false;

  constructor(
    submit: (line: string) => void,
    private readonly quit: () => void,
  ) {
    this.screen.addChild(this.transcript);
    this.screen.addChild(this.controls);
    const footer = new Text("", 0, 0);
    this.screen.addChild({
      invalidate: () => footer.invalidate(),
      render: (width) => {
        footer.setText(this.help());
        return footer.render(width);
      },
    });
    const provider = new CombinedAutocompleteProvider(commands, process.cwd());
    this.editor.setAutocompleteProvider({
      async getSuggestions(lines, row, col, options) {
        // File references are deliberate edits. Never complete a path into an attachment.
        if (row !== 0 || lines.length !== 1 || col !== lines[0]!.length || !/^\/[a-z]*$/i.test(lines[0]!)) return null;
        const result = await provider.getSuggestions(lines, row, col, options);
        if (!result) return null;
        return {
          prefix: result.prefix,
          items: result.items
            .filter((item) => item.value.startsWith(result.prefix.slice(1).toLowerCase()))
            .map((item) => ({ ...item, label: "/" + item.label })),
        };
      },
      shouldTriggerFileCompletion: () => false,
      applyCompletion: provider.applyCompletion.bind(provider),
    });
    this.editor.onChange = () => {
      const text = this.editor.getExpandedText();
      try {
        const files = text.includes("@")
          ? draftParts(text).flatMap((part) => (part.type === "file" ? [basename(part.path)] : []))
          : [];
        this.files.setText(files.length ? accent(files.length + " 个附件  ·  " + safeText(files.join("  ·  "))) : "");
      } catch (error) {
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
    this.screen.addInputListener((data) => {
      if (matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+d")) {
        quit();
        return { consume: true };
      }
      if (this.active === this.editor && data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
        const { line, col } = this.editor.getCursor();
        const row = this.editor.getLines()[line] ?? "";
        const value = pastedText(
          safeText(data.slice(6, -6).replace(/\r\n?/g, "\n")),
          row.slice(0, col),
          row.slice(col),
        );
        return { data: "\x1b[200~" + value + "\x1b[201~" };
      }
      if (this.active instanceof SelectList && /^[1-9]$/.test(data)) {
        if (Number(data) <= this.optionCount) this.active.setSelectedIndex(Number(data) - 1);
        this.screen.requestRender();
        return { consume: true };
      }
      return undefined;
    });
  }
  start() {
    if (this.started) return;
    this.started = true;
    process.stdin.on("end", this.quit);
    process.on("exit", this.close);
    process.on("SIGTERM", this.quit);
    this.dismiss();
    this.screen.start();
  }
  close = () => {
    if (!this.started) return;
    this.started = false;
    process.stdin.off("end", this.quit);
    process.off("exit", this.close);
    process.off("SIGTERM", this.quit);
    this.screen.stop();
  };
  get busy() {
    return this.active !== this.editor;
  }
  private focus(control: Component, title?: string) {
    this.controls.clear();
    if (title) this.controls.addChild(new Text(accent(safeText(title)), 0, 0));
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
  select(picker: Picker) {
    this.optionCount = picker.items.length;
    const items = picker.items.map(({ label, detail }, index) => ({
      value: String(index),
      label: index + 1 + ". " + safeText(label),
      description: detail ? safeText(detail) : undefined,
    }));
    // A confirmation has no default decision. Focus the hint until an explicit selection.
    if (picker.selected < 0) items.push({ value: "", label: "请选择后确认", description: undefined });
    const list = new SelectList(items, 8, selection);
    list.setSelectedIndex(picker.selected < 0 ? items.length - 1 : picker.selected);
    list.onSelect = ({ value }) => {
      if (!value) return;
      const interaction = this.interaction;
      this.dismiss();
      picker.choose(Number(value));
      if (this.busy) this.interaction = interaction;
      else this.onIdle?.();
    };
    list.onCancel = () => {
      this.dismiss();
      picker.cancel?.();
      this.onIdle?.();
    };
    this.focus(list, picker.title);
  }
  ask(title: string, submit: (value: string) => void) {
    const input = new Input({ prompt: "› " });
    input.onSubmit = (value) => {
      if (!value.trim()) return;
      this.dismiss();
      submit(value.trim());
    };
    input.onEscape = () => this.dismiss();
    this.focus(input, title);
  }
  restore(text: string) {
    if (!this.editor.getText()) this.editor.setText(text);
    this.refresh();
  }
  private help() {
    if (this.active instanceof SelectList) return muted("↑↓ 选择   Enter 确认   Esc 返回");
    if (this.active instanceof Input) return muted("Enter 提交   Esc 返回");
    if (this.editor.isShowingAutocomplete()) return muted("↑↓ 选择   Tab 补全   Enter 执行   Esc 收起");
    const hint = this.running ? "Enter 追加指令  ·  /stop 停止" : "输入消息  ·  拖入文件  ·  / 查看命令";
    return (this.status ? safeText(this.status) + "\n" : "") + muted(hint);
  }
  refresh() {
    this.screen.requestRender();
  }
}
