import { Container, Markdown, type MarkdownTheme } from "#tui";

import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform, type MarkdownTransformer } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
  private text: string;
  private markdownTheme: MarkdownTheme;
  private outputPad: number;
  private zoneLines?: { source: readonly string[]; lines: string[] };

  constructor(
    text: string,
    markdownTheme: MarkdownTheme = getMarkdownTheme(),
    outputPad = 1,
    private readonly markdownTransformers: readonly MarkdownTransformer[] = [],
  ) {
    super();
    this.text = text;
    this.markdownTheme = markdownTheme;
    this.outputPad = outputPad;
    this.rebuild();
  }

  setOutputPad(padding: number): void {
    this.outputPad = padding;
    this.rebuild();
  }

  private rebuild(): void {
    this.clear();
    // The Markdown pads and colors its own background: a Box around it would keep a second full-width copy of every
    // line, with identical output.
    this.addChild(
      new Markdown(
        this.text,
        this.outputPad,
        1,
        this.markdownTheme,
        {
          color: (content: string) => theme.fg("userMessageText", content),
          bgColor: (content: string) => theme.bg("userMessageBg", content),
        },
        {
          preserveOrderedListMarkers: true,
          preserveBackslashEscapes: true,
          transform: createMarkdownTransform("user", () => false, this.markdownTransformers),
        },
      ),
    );
  }

  override render(width: number): readonly string[] {
    const lines = super.render(width);
    if (lines.length === 0) {
      return lines;
    }

    // Container output is shared across frames; copy it once per change instead of mutating it.
    if (this.zoneLines?.source !== lines) {
      const zoned = [...lines];
      zoned[0] = OSC133_ZONE_START + zoned[0];
      zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
      this.zoneLines = { source: lines, lines: zoned };
    }
    return this.zoneLines.lines;
  }
}
