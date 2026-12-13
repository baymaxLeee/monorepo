import { extname } from "node:path";
import { styleText } from "node:util";

import { common, createLowlight } from "lowlight";

import {
  backgroundAnsi,
  colorToOklch,
  getTerminalColorMode,
  okhslColor,
  rgbColor,
  styleTextWithAnsi,
  type MarkdownTheme,
  type RgbColor,
  type TerminalColors,
  type TerminalColorScheme,
} from "#tui";

// Use the terminal's own palette. Role names and markers survive monochrome output.
export const accent = (text: string) => styleText("cyan", text);
export const muted = (text: string) => styleText("dim", text);
export const bold = (text: string) => styleText("bold", text);
export const assistant = (text: string) => styleText("green", text);
export const tool = (text: string) => styleText("magenta", text);
export const warning = (text: string) => styleText("yellow", text);
export const failure = (text: string) => styleText("red", text);

export const selection = {
  selectedPrefix: accent,
  selectedText: accent,
  description: muted,
  scrollInfo: muted,
  noMatch: muted,
};

const syntax = createLowlight(common);
type Node = ReturnType<typeof syntax.highlight>["children"][number];
function colored(node: Node): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return "";
  const value = node.children.map(colored).join("");
  const classes = String(node.properties.className);
  const paint = /comment/.test(classes)
    ? muted
    : /string|addition/.test(classes)
      ? assistant
      : /deletion/.test(classes)
        ? failure
        : /keyword|literal/.test(classes)
          ? tool
          : /number|title/.test(classes)
            ? warning
            : accent;
  return value.split("\n").map(paint).join("\n");
}
const aliases: Record<string, string> = {
  tsx: "typescript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  zsh: "bash",
  vue: "xml",
  html: "xml",
  yml: "yaml",
};
export function fileCode(code: string, path: string) {
  return highlightCode(code, extname(path).slice(1)).join("\n");
}
function highlightCode(code: string, language?: string) {
  const key = language?.split(/\s+/)[0]?.toLowerCase() ?? "";
  const lang = Object.hasOwn(aliases, key) ? aliases[key] : key;
  if (lang && syntax.registered(lang)) {
    try {
      return syntax.highlight(lang, code).children.map(colored).join("").split("\n");
    } catch {
      /* Preserve the original source. */
    }
  }
  return code.split("\n").map(accent);
}
export const markdownTheme: MarkdownTheme = {
  highlightCode,
  heading: assistant,
  link: accent,
  linkUrl: muted,
  code: tool,
  codeBlock: accent,
  codeBlockBorder: (fence) => muted("── " + fence.slice(3)),
  quote: (text) => text,
  quoteBorder: muted,
  hr: muted,
  listBullet: assistant,
  bold,
  italic: (text) => styleText("italic", text),
  strikethrough: (text) => styleText("strikethrough", text),
  underline: (text) => styleText("underline", text),
};

/** OKLab lightness of an sRGB color, 0-1. */
function oklabLightness(color: RgbColor): number {
  return colorToOklch(rgbColor(color.r, color.g, color.b)).l;
}

/** WCAG 2 relative luminance. */
function relativeLuminance({ r, g, b }: RgbColor): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG 2 contrast ratio, 1-21. */
function wcagContrast(first: RgbColor, second: RgbColor): number {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/**
 * Whether a terminal is dark or light, from its reported colors: the direction of its own foreground
 * when text can be readable that way, otherwise dark when white text has more contrast on the
 * background than black text.
 */
function terminalAppearance(background: RgbColor, foreground?: RgbColor): TerminalColorScheme {
  const white = { r: 255, g: 255, b: 255 };
  const black = { r: 0, g: 0, b: 0 };
  const whiteContrast = wcagContrast(white, background);
  const blackContrast = wcagContrast(black, background);
  if (foreground) {
    const foregroundL = oklabLightness(foreground);
    const backgroundL = oklabLightness(background);
    if (Math.abs(foregroundL - backgroundL) > 0.05) {
      const appearance = foregroundL > backgroundL ? "dark" : "light";
      const best = appearance === "dark" ? whiteContrast : blackContrast;
      if (best >= 4.5) return appearance;
    }
  }
  return whiteContrast >= blackContrast ? "dark" : "light";
}
function detectColorFgBgTheme(env: NodeJS.ProcessEnv = process.env): TerminalColorScheme | undefined {
  const bg = env.COLORFGBG?.split(";").at(-1)?.trim();
  if (!bg || !/^\d{1,2}$/.test(bg)) return undefined;
  const index = Number(bg);
  if (index > 15) return undefined;
  return index <= 6 || index === 8 ? "dark" : "light";
}

/**
 * Whether the terminal is dark or light. The background it renders decides, classified the same way the
 * system theme does. Without a reported background: the terminal's light/dark report, then COLORFGBG,
 * then dark.
 */
function detectTerminalColorScheme(
  colors: TerminalColors = {},
  reportedScheme?: TerminalColorScheme,
  env: NodeJS.ProcessEnv = process.env,
): TerminalColorScheme {
  const { background, foreground } = colors;
  if (background) return terminalAppearance(background, foreground);
  return reportedScheme ?? detectColorFgBgTheme(env) ?? "dark";
}

function toolBackgrounds() {
  const mode = getTerminalColorMode();
  return {
    dark: {
      pending: backgroundAnsi(okhslColor(229, 0.05, 0.24), mode),
      success: backgroundAnsi(okhslColor(158, 0.46, 0.25), mode),
      error: backgroundAnsi(okhslColor(19, 0.54, 0.25), mode),
    },
    light: {
      pending: backgroundAnsi(okhslColor(248, 0.03, 0.91), mode),
      success: backgroundAnsi(okhslColor(156, 0.21, 0.91), mode),
      error: backgroundAnsi(okhslColor(24, 0.23, 0.91), mode),
    },
  };
}

export class ToolPalette {
  readonly enabled = bold("x") !== "x";
  private readonly colors = toolBackgrounds();
  private scheme = detectTerminalColorScheme();

  update(colors: TerminalColors, scheme?: TerminalColorScheme) {
    const next = detectTerminalColorScheme(colors, scheme);
    if (this.scheme === next) return false;
    this.scheme = next;
    return true;
  }

  paint(tone: "pending" | "success" | "error", text: string) {
    return this.enabled ? styleTextWithAnsi(text, undefined, this.colors[this.scheme][tone], {}) : text;
  }
}
