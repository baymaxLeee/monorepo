import { styleText } from "node:util";

import {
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

import { pastedText } from "./composer";
import { safeText } from "./output";

interface Picker {
  title: string;
  items: readonly { label: string; detail?: string }[];
  selected: number;
  choose(index: number): void;
  cancel?(): void;
}

const accent = (text: string) => styleText("cyan", text);
const muted = (text: string) => styleText("dim", text);
const theme = { selectedPrefix: accent, selectedText: accent, description: muted, scrollInfo: muted, noMatch: muted };

export class Terminal {
  private readonly screen = new TuiMainScreen(new ProcessTerminal());
  private readonly history = new Container();
  private readonly footer = new Text("", 0, 0);
  private readonly controls = new Container();
  private readonly editor = new Editor(this.screen, { borderColor: muted, selectList: theme });
  private active: Component = this.editor;
  private optionCount = 0;
  private partial = "";
  private line = new Text("", 0, 0);
  private started = false;
  interaction?: string;
  onIdle?: () => void;
  status = "本机会话";
  hint = "输入消息  ·  拖入文件  ·  / + Enter 菜单";

  constructor(
    submit: (line: string) => void,
    private readonly quit: () => void,
  ) {
    this.screen.addChild(this.history);
    this.history.addChild(this.line);
    this.screen.addChild(this.footer);
    this.screen.addChild(this.controls);
    this.editor.onSubmit = (text) => {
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
    const list = new SelectList(items, 8, theme);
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
  write(text: string) {
    const content = this.partial + safeText(text);
    const boundary = content.lastIndexOf("\n");
    if (boundary >= 0) {
      this.line.setText(content.slice(0, boundary));
      this.line = new Text("", 0, 0);
      this.history.addChild(this.line);
    }
    this.partial = content.slice(boundary + 1);
    this.line.setText(this.partial);
    this.screen.requestRender();
  }
  refresh() {
    const hint = this.active instanceof SelectList ? "↑↓ 选择   Enter 确认   Esc 返回" : this.hint;
    this.footer.setText(muted(safeText(this.status + "\n" + hint)));
    this.screen.requestRender();
  }
}
