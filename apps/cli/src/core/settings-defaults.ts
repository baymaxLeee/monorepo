import type { ScrollViewScrollbar, WheelScrollLines } from "#tui";

export type TuiMode = "fullscreen" | "regular";
export type FullscreenExitOutput = "transcript" | "resume-hint";
export type MermaidRenderingMode = "off" | "final" | "streaming";
export interface TerminalSettings {
  currentTheme: string;
  doubleEscapeAction: "tree" | "fork" | "none";
  treeFilterMode: "default" | "user-only" | "all";
  showHardwareCursor: boolean;
  hideThinkingBlock: boolean;
  mermaidRenderingMode: MermaidRenderingMode;
  showImages: boolean;
  imageWidthCells: number;
  clearOnShrink: boolean;
  showTerminalProgress: boolean;
  editorPaddingX: number;
  outputPad: 0 | 1;
  autocompleteMaxVisible: number;
  tuiMode: TuiMode;
  fullscreenExitOutput: FullscreenExitOutput;
  fullscreenScrollbar: ScrollViewScrollbar;
  fullscreenCopyOnSelect: boolean;
  fullscreenWheelScrollLines: WheelScrollLines;
}

export const SETTINGS_DEFAULTS: Readonly<TerminalSettings> = {
  currentTheme: "system",
  doubleEscapeAction: "tree",
  treeFilterMode: "default",
  showHardwareCursor: false,
  mermaidRenderingMode: "streaming",
  hideThinkingBlock: false,
  showImages: true,
  imageWidthCells: 60,
  clearOnShrink: false,
  showTerminalProgress: false,
  editorPaddingX: 0,
  outputPad: 1,
  autocompleteMaxVisible: 5,
  tuiMode: "fullscreen",
  fullscreenExitOutput: "transcript",
  fullscreenScrollbar: "auto",
  fullscreenCopyOnSelect: true,
  fullscreenWheelScrollLines: "auto",
};
