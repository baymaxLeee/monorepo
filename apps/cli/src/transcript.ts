import { Container, Markdown, Spacer, Text } from "#tui";

import { safeText } from "./output";
import { accent, assistant, bold, failure, markdownTheme, muted, tool, warning } from "./theme";

const toolLabels = new Map([
  ["ask_user", "向你提问"],
  ["bash", "终端命令"],
  ["read_file", "读取文件"],
  ["write_file", "写入文件"],
  ["apply_patch", "编辑文件"],
]);

export class Transcript extends Container {
  private readonly live = new Map<string, { source: string; view: Markdown }>();

  constructor(private readonly refresh: () => void) {
    super();
  }

  private row(text: string, space = false, body?: Markdown) {
    if (space && this.children.length) this.addChild(new Spacer());
    this.addChild(new Text(text, 0, 0));
    if (body) this.addChild(body);
    this.refresh();
  }

  notice(text: string) {
    const message = safeText(text).trim();
    if (message) this.row(muted("  " + message));
  }

  error(text: string) {
    this.row(failure("! " + safeText(text)));
  }

  tool(name: string) {
    this.row(tool("◇ 工具") + "  " + safeText(toolLabels.get(name) ?? name), true);
  }

  request(title: string, detail?: string) {
    this.row(warning(bold("? " + safeText(title))) + (detail ? "\n" + safeText(detail) : ""), true);
  }

  user(text: string) {
    this.row(accent(bold("› 你") + "  " + safeText(text)), true);
  }

  // Keep one Markdown component per open text part. Previously rendered blocks
  // keep their layout while a split span, fence or table is still changing.
  assistant(text: string, id?: string) {
    const delta = safeText(text);
    if (!delta) return;
    const live = id === undefined ? undefined : this.live.get(id);
    if (live) {
      live.source += delta;
      live.view.setText(live.source);
      this.refresh();
      return;
    }
    const view = new Markdown(delta, 1, 0, markdownTheme);
    if (id !== undefined) this.live.set(id, { source: delta, view });
    this.row(assistant(bold("● Baymax")), true, view);
  }

  finish(id?: string) {
    if (id === undefined) this.live.clear();
    else this.live.delete(id);
  }
}
