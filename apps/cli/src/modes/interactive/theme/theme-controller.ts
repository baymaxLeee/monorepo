import type { RgbColor, TerminalColors, TerminalColorScheme, TUI } from "#tui";

import { colorEnabled, updateTerminalTheme } from "./theme.ts";
/**
 * How long the system theme stays grayscale before falling back to palette indices. Terminals answer
 * the trailing DA1 request right after the color replies, so this only matters for terminals that
 * answer neither. Replies arriving later still apply.
 */
const TERMINAL_QUERY_TIMEOUT_MS = 100;

/**
 * Query the terminal's colors and pass them to `apply` when the query completes or times out, and again
 * if the terminal answers after the timeout. A failed query applies no colors. Settles after the first apply.
 */
export function requestTerminalColors(ui: TUI, apply: (colors: TerminalColors) => void): Promise<void> {
  let query: Promise<TerminalColors>;
  try {
    query = ui.queryTerminalColors({ timeoutMs: TERMINAL_QUERY_TIMEOUT_MS, onLateReply: apply });
  } catch {
    // Treat a failed query like a terminal that does not report colors.
    query = Promise.resolve({});
  }
  return query.then(apply, () => apply({}));
}

function sameRgb(a: RgbColor | undefined, b: RgbColor | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.r === b.r && a.g === b.g && a.b === b.b);
}

function sameTerminalColors(a: TerminalColors, b: TerminalColors): boolean {
  if (!sameRgb(a.foreground, b.foreground) || !sameRgb(a.background, b.background)) return false;
  if (a.palette === b.palette) return true;
  if (!a.palette || !b.palette || a.palette.length !== b.palette.length) return false;
  return a.palette.every((color, index) => sameRgb(color, b.palette?.[index]));
}

export class InteractiveThemeController {
  private terminalColors?: TerminalColors;
  private scheme?: TerminalColorScheme;
  private terminalColorSchemeUnsubscribe?: () => void;
  private query = 0;
  constructor(
    private readonly ui: TUI,
    private readonly onChanged: () => void,
  ) {}
  rebindTui(): void {
    if (!colorEnabled) return;
    this.terminalColorSchemeUnsubscribe?.();
    this.terminalColorSchemeUnsubscribe = this.ui.onTerminalColorSchemeChange((scheme) =>
      this.queryTerminalColors(scheme),
    );
    this.ui.setTerminalColorSchemeNotifications(true);
    this.queryTerminalColors(this.scheme);
  }
  private queryTerminalColors(scheme?: TerminalColorScheme) {
    const query = ++this.query;
    void requestTerminalColors(this.ui, (colors) => {
      if (query !== this.query) return;
      if (this.terminalColors && Object.keys(colors).length === 0) colors = this.terminalColors;
      if (this.terminalColors && this.scheme === scheme && sameTerminalColors(this.terminalColors, colors)) return;
      this.scheme = scheme;
      this.terminalColors = colors;
      updateTerminalTheme(colors, scheme);
      this.onChanged();
    });
  }
  dispose() {
    this.query++;
    if (!this.terminalColorSchemeUnsubscribe) return;
    this.terminalColorSchemeUnsubscribe();
    this.terminalColorSchemeUnsubscribe = undefined;
    this.ui.setTerminalColorSchemeNotifications(false);
  }
}
