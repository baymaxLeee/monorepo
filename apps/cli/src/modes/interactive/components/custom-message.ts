import { Box, Container, Markdown, type MarkdownTheme, Spacer, Text } from "#tui";

import { getMarkdownTheme, theme } from "../theme/theme.ts";

export class CustomMessageComponent extends Container {
  private box: Box;
  constructor(
    private readonly message: { customType: string; content: string },
    private outputPad = 1,
    private readonly markdownTheme: MarkdownTheme = getMarkdownTheme(),
  ) {
    super();
    this.addChild(new Spacer(1));
    this.box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
    this.addChild(this.box);
    this.rebuild();
  }
  setOutputPad(outputPad: number): void {
    if (this.outputPad !== outputPad) {
      this.outputPad = outputPad;
      this.rebuild();
    }
  }

  override invalidate(): void {
    super.invalidate();
    this.rebuild();
  }

  private rebuild(): void {
    this.box.clear();
    this.box.setPaddingX(this.outputPad);

    // Default rendering: label + content
    const label = theme.fg("customMessageLabel", `\x1b[1m[${this.message.customType}]\x1b[22m`);
    this.box.addChild(new Text(label, 0, 0));
    this.box.addChild(new Spacer(1));

    const text = this.message.content;
    this.box.addChild(
      new Markdown(text, 0, 0, this.markdownTheme, { color: (text: string) => theme.fg("customMessageText", text) }),
    );
  }
}
