import { styleText } from "node:util";

import type { MarkdownTheme } from "#tui";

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

export const markdownTheme: MarkdownTheme = {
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
