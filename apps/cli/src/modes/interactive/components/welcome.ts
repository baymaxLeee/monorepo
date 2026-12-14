import { backgroundAnsi, foregroundAnsi, mixColors, rgbColor, truncateToWidth, type Component, type TUI } from "#tui";

import manifest from "../../../../package.json" with { type: "json" };
import { safeText } from "../../../core/messages.ts";
import { theme } from "../theme/theme.ts";
import { formatCwdForFooter } from "./footer.ts";

// Pairs of pixel rows share one terminal row. Dots leave the terminal background visible.
const TABBY = [
  "..dd.........dd",
  "..dhd.......dhd",
  "..dppd.....dppd",
  "..dpphdddddhppd",
  "..dhhbdbdbdbbhd",
  "..dbbbddbddbbbd",
  ".dbbhhbbdbbhhbbd..dddddddd",
  ".ddhdddhhhdddhdddbbddbbddbdd",
  ".dbdg*dhhhd*gdbdbbdbbddbbddbd",
  "ddbdgddwwwddgdbddbbdbbddbbddbd",
  ".dhhwwwwpwwwwhhdhbbdbbdbbbddbbd",
  "wwdbwwdwdwdwwbdwwhbbbbbbbbbbdbd",
  ".wdhwwwdwdwwwhdwhhbbbbbbhhbbddbd",
  "...ddhwwwwwhddbhhbbbbbbhhhbbdbbd",
  "...dbbwwwwwbbbhhbbbbbbhhhdddhhbd",
  "..dhhhhwwwhhhhdhhbbbbdddbbhddbd",
  ".dwwwwwdbdwwwwwdbddddhbbddbhhd",
  ".dwhwhwdddwhwhwddddhbbddbbhhd",
  "..ddddd...ddddd....ddddddddd",
  "",
];
const columns = Math.max(...TABBY.map((line) => line.length));
const height = TABBY.length / 2;

function tabby() {
  const { accent, warning, success, error, text } = theme.colors;
  const light = theme.appearance === "light";
  const fur = mixColors(rgbColor(174, 115, 65), warning, 0.24, "srgb");
  const palette = {
    d: mixColors(rgbColor(48, 32, 24), accent, light ? 0.08 : 0.17, "srgb"),
    b: fur,
    h: mixColors(fur, rgbColor(255, 218, 166), 0.5, "srgb"),
    w: mixColors(rgbColor(255, 239, 213), text, light ? 0.12 : 0.06, "srgb"),
    p: mixColors(rgbColor(252, 161, 143), error, 0.35, "srgb"),
    g: success,
    "*": rgbColor(255, 255, 255),
  };
  const mode = theme.getColorMode();
  const fg = new Map<string, string>();
  const bg = new Map<string, string>();
  for (const [key, color] of Object.entries(palette)) {
    fg.set(key, foregroundAnsi(color, mode));
    bg.set(key, backgroundAnsi(color, mode));
  }
  const lines: string[] = [];
  for (let y = 0; y < TABBY.length; y += 2) {
    let line = " ";
    let ink = ".";
    let fill = ".";
    for (let x = 0; x < columns; x++) {
      const top = TABBY[y]![x] ?? ".";
      const bottom = TABBY[y + 1]![x] ?? ".";
      const nextInk = top === "." ? bottom : top;
      const nextFill = top === "." ? "." : bottom;
      if (nextFill !== fill) line += bg.get(nextFill) ?? "\x1b[49m";
      if (nextInk !== "." && nextInk !== ink) line += fg.get(nextInk);
      line += top !== "." ? "▀" : bottom !== "." ? "▄" : " ";
      ink = nextInk;
      fill = nextFill;
    }
    lines.push(line + "\x1b[0m");
  }
  return lines;
}

export class WelcomeHeader implements Component {
  private art?: string[];
  private readonly path: string;

  constructor(
    private readonly tui: TUI,
    workspace: string,
  ) {
    this.path = safeText(formatCwdForFooter(workspace, process.env.HOME || process.env.USERPROFILE)).replace(
      /[\r\n\t]/g,
      " ",
    );
  }

  invalidate() {
    this.art = undefined;
  }

  render(width: number) {
    const title = theme.bold(theme.fg("accent", "comer")) + theme.fg("dim", " v" + manifest.version);
    const available = width - columns - 5;
    if (available < 16 || this.tui.terminal.rows < height + 11) return [truncateToWidth(" " + title, width)];
    const lines = (this.art ??= tabby()).slice();
    const center = Math.floor(height / 2);
    lines[center - 1] += "   " + truncateToWidth(title, available);
    lines[center + 1] += "   " + theme.fg("muted", truncateToWidth(this.path, available));
    return lines;
  }
}
