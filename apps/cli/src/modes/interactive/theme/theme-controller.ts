import type { RgbColor, TerminalColors, TUI } from "#tui";

import {
  getTerminalTheme,
  colorEnabled,
  stopThemeWatcher,
  markTerminalColorsPending,
  parseAutoThemeSetting,
  resolveThemeSetting,
  SYSTEM_THEME_NAME,
  setTerminalColorScheme,
  setTerminalColors,
  setTheme,
  type TerminalTheme,
} from "./theme.ts";

type ThemeResult = { success: boolean; error?: string };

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

/**
 * Applies the theme setting and keeps it in sync with the terminal. The theme applies immediately, and the
 * terminal's colors update it when they arrive; the system theme renders in grayscale until then. Callers
 * that bake theme colors into content can wait for the colors with `waitForTerminalColors()`.
 */
export class InteractiveThemeController {
  private readonly ui: TUI;
  private readonly getThemeSetting: () => string;
  private query = 0;
  private readonly showError: (message: string) => void;
  private readonly onChanged: () => void;

  // Last reported colors; a query that times out keeps them instead of erasing them.
  private terminalColors: TerminalColors | undefined;
  private activeThemeName: string | undefined;
  private previewing = false;
  private autoSyncEnabled = false;
  private terminalColorSchemeUnsubscribe: (() => void) | undefined;
  // Settles when the latest color query completed or timed out, and its colors applied.
  private terminalColorQuery: Promise<void> = Promise.resolve();

  constructor(
    ui: TUI,
    options: {
      getThemeSetting: () => string;
      showError: (message: string) => void;
      onChanged: () => void;
    },
  ) {
    this.ui = ui;
    this.getThemeSetting = options.getThemeSetting;
    this.showError = options.showError;
    this.onChanged = options.onChanged;

    this.activeThemeName = this.resolveThemeName();
    // The system theme starts in grayscale; color follows once the terminal reports its colors.
    markTerminalColorsPending();
    setTheme(this.activeThemeName);
  }

  rebindTui(): void {
    this.terminalColorSchemeUnsubscribe?.();
    this.bindTerminalColorSchemeListener();
    this.applyFromSettings();
  }

  /**
   * Apply the theme setting now and query the terminal's colors, which update the theme when they arrive.
   * Theme pairs and the system theme follow terminal appearance changes.
   */
  applyFromSettings(): void {
    this.previewing = false;
    const themeSetting = this.getThemeSetting();
    const themeName = this.resolveThemeName();
    this.setAutoSync(
      colorEnabled && (parseAutoThemeSetting(themeSetting) !== undefined || themeName === SYSTEM_THEME_NAME),
    );
    this.applyThemeName(themeName, true);
    if (colorEnabled && this.terminalColorSchemeUnsubscribe) this.queryTerminalColors();
  }

  /**
   * Wait until the latest color query completed or timed out. Content that bakes theme colors into
   * strings, such as the startup header, should be built after this. Terminals answer the DA1 request
   * right after the color replies, so this only takes the full timeout when a terminal answers nothing.
   */
  waitForTerminalColors(): Promise<void> {
    return this.terminalColorQuery;
  }

  preview(themeSettingOrName: string): void {
    if (themeSettingOrName === this.getThemeSetting()) {
      this.cancelPreview();
      return;
    }
    const themeName = resolveThemeSetting(themeSettingOrName, getTerminalTheme()) ?? this.activeThemeName;
    if (!themeName) return;
    if (setTheme(themeName).success) {
      this.previewing = true;
      this.notifyChanged();
    }
  }

  cancelPreview(): void {
    if (!this.previewing) return;
    this.previewing = false;
    this.applyThemeName(this.resolveThemeName());
  }

  dispose(): void {
    this.query++;
    stopThemeWatcher();
    this.setAutoSync(false);
    this.terminalColorSchemeUnsubscribe?.();
    this.terminalColorSchemeUnsubscribe = undefined;
  }

  getTerminalTheme(): TerminalTheme {
    return getTerminalTheme();
  }

  private resolveThemeName(): string {
    return resolveThemeSetting(this.getThemeSetting(), getTerminalTheme()) ?? SYSTEM_THEME_NAME;
  }

  private applyThemeName(themeName: string, showError = false): ThemeResult {
    const result = setTheme(themeName, this.terminalColorSchemeUnsubscribe ? () => this.notifyChanged() : undefined);
    this.activeThemeName = result.success ? themeName : SYSTEM_THEME_NAME;
    this.notifyChanged();
    if (!result.success && showError) {
      this.showError(`Failed to load theme "${themeName}": ${result.error}\nFell back to the system theme.`);
    }
    return result;
  }

  /** Query the terminal's colors without waiting for them; `waitForTerminalColors()` waits for this query. */
  private queryTerminalColors(): void {
    const query = ++this.query;
    this.terminalColorQuery = requestTerminalColors(this.ui, (colors) => {
      if (query === this.query) this.applyTerminalColors(colors);
    });
  }

  /**
   * Record reported colors: themes use the default colors for tokens set to "", the system theme is
   * generated from all of them, and light/dark detection uses them. Re-renders only when they changed.
   */
  private applyTerminalColors(reported: TerminalColors): void {
    const previous = this.terminalColors;
    const next: TerminalColors = {
      foreground: reported.foreground ?? previous?.foreground,
      background: reported.background ?? previous?.background,
      palette: reported.palette ?? previous?.palette,
    };
    // Re-rendering rebuilds every component, so skip it when nothing changed (including timeouts).
    if (previous && sameTerminalColors(previous, next)) return;
    this.terminalColors = next;
    setTerminalColors(next);
    if (this.reapplyForTerminal()) return;
    this.ui.invalidate();
    this.ui.requestRender();
  }

  /**
   * Re-apply the setting after the terminal's colors or appearance changed: regenerate the system theme,
   * or switch the theme of a pair.
   */
  private reapplyForTerminal(): boolean {
    if (this.previewing) return false;
    const themeName = this.resolveThemeName();
    if (themeName === SYSTEM_THEME_NAME || themeName !== this.activeThemeName) {
      this.applyThemeName(themeName);
      return true;
    }
    return false;
  }

  private setAutoSync(enabled: boolean): void {
    if (!this.terminalColorSchemeUnsubscribe || this.autoSyncEnabled === enabled) return;
    this.autoSyncEnabled = enabled;
    this.ui.setTerminalColorSchemeNotifications(enabled);
  }

  private bindTerminalColorSchemeListener(): void {
    this.terminalColorSchemeUnsubscribe = this.ui.onTerminalColorSchemeChange((terminalTheme) =>
      this.applyTerminalColorSchemeChange(terminalTheme),
    );
  }

  /**
   * The terminal reported a light/dark switch. Its colors changed too, so query them again: they decide
   * the appearance. The reported scheme only matters for terminals that do not report their background.
   */
  private applyTerminalColorSchemeChange(terminalTheme: TerminalTheme): void {
    if (!this.autoSyncEnabled) return;
    const previous = getTerminalTheme();
    setTerminalColorScheme(terminalTheme);
    if (getTerminalTheme() !== previous) this.reapplyForTerminal();
    this.queryTerminalColors();
  }

  private notifyChanged(): void {
    this.ui.invalidate();
    this.onChanged();
  }
}
