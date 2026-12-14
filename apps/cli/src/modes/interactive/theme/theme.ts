import * as fs from "node:fs";
import * as path from "node:path";

import type { LocalReasoningEffort } from "@repo/runtime-local/bridge";
import { resolveRuntimeHome } from "@repo/runtime-local/home";

import {
  backgroundAnsi,
  type Color,
  colorToOklch,
  type EditorTheme,
  foregroundAnsi,
  getTerminalColorMode,
  type MarkdownTheme,
  mixColors,
  parseColor,
  type RgbColor,
  rgbColor,
  type SelectListTheme,
  type SettingsListTheme,
  styleTextWithAnsi,
  type TerminalColorMode,
  type TerminalColors,
  type TextAttributes,
} from "#tui";

import { closeWatcher, watchWithErrorHandler } from "../../../utils/fs-watch.ts";
import { getHighlightLanguageCount, highlight, supportsLanguage } from "../../../utils/syntax-highlight.ts";
import { stripBom } from "../../../utils/text.ts";
import dark from "./dark.json";
import light from "./light.json";
import { generateSystemThemeColors, SYSTEM_THEME_NAME, terminalAppearance } from "./system-theme.ts";
import { validateThemeJson, type ValidatedThemeJson as ThemeJson } from "./theme-schema.ts";
import {
  THEME_TOKENS,
  type ThemeBg,
  type ThemeColor,
  type ThemeColorValues,
  type ResolvedThemeColorValues,
  type ThemeToken,
} from "./theme-tokens.ts";

export { SYSTEM_THEME_NAME } from "./system-theme.ts";
export type { ThemeBg, ThemeColor, ThemeToken };
export type TerminalTheme = "dark" | "light";
type ColorValue = string | number;
export const colorEnabled = !process.env.NO_COLOR && process.env.TERM !== "dumb";
export interface ThemeStyle extends TextAttributes {
  fg?: ThemeColor | Color;
  bg?: ThemeBg | Color;
}

function resolveVarRefs(
  value: ColorValue,
  vars: Record<string, ColorValue>,
  visited = new Set<string>(),
): string | number {
  if (typeof value === "number" || value === "" || value.startsWith("#") || /^ok(lch|hsl)\(/i.test(value)) {
    return value;
  }
  if (visited.has(value)) {
    throw new Error(`Circular variable reference detected: ${value}`);
  }
  if (!Object.hasOwn(vars, value)) {
    throw new Error(`Variable reference not found: ${value}`);
  }
  visited.add(value);
  return resolveVarRefs(vars[value], vars, visited);
}

function resolveThemeColors<T extends Record<string, ColorValue>>(
  colors: T,
  vars: Record<string, ColorValue> = {},
): Record<keyof T, string | number> {
  const resolved: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(colors)) {
    resolved[key] = resolveVarRefs(value, vars);
  }
  return resolved as Record<keyof T, string | number>;
}

function withThemeTokenFallbacks<Value>(values: ThemeColorValues<Value>): ResolvedThemeColorValues<Value> {
  const resolved = { ...values } as Partial<ResolvedThemeColorValues<Value>>;
  for (const [rawName, descriptor] of Object.entries(THEME_TOKENS)) {
    if (!("fallback" in descriptor)) continue;
    const name = rawName as ThemeToken;
    if (resolved[name] !== undefined) continue;
    const fallback = descriptor.fallback as ThemeToken;
    const fallbackValue = resolved[fallback];
    if (fallbackValue === undefined) {
      throw new Error(`Theme token ${rawName} has unresolved fallback ${descriptor.fallback}`);
    }
    resolved[name] = fallbackValue;
  }
  return resolved as ResolvedThemeColorValues<Value>;
}

// ============================================================================
// Appearance & Terminal Default Colors
// ============================================================================

/** The background a theme is designed for. */
export type ThemeAppearance = TerminalTheme;

// The terminal's reported colors. Replaced (never mutated) on update, so themes can cache resolved colors
// by identity.
let terminalColors: TerminalColors = {};
// While the terminal color query is in flight, the system theme renders in grayscale.
let terminalColorsPending = true;
// The terminal's last light/dark report (mode 2031). Only used while it has not reported a background.
let terminalColorScheme: TerminalTheme | undefined;

/**
 * Record the terminal's reported colors. Themes use the default colors for tokens set to "" (terminal
 * default); the system theme is generated from all of them. Ends the pending state.
 */
export function setTerminalColors(colors: TerminalColors): void {
  terminalColors = { ...colors };
  terminalColorsPending = false;
}

/** Record the terminal's light/dark report, the fallback for terminals that do not report their background. */
export function setTerminalColorScheme(scheme: TerminalTheme | undefined): void {
  terminalColorScheme = scheme;
}

/** Render the system theme in grayscale until `setTerminalColors()` reports the terminal's colors. */
export function markTerminalColorsPending(): void {
  terminalColorsPending = true;
}

/** Assumed terminal default colors when the terminal does not report them. */
const GUESSED_DEFAULT_COLORS: Record<ThemeAppearance, { foreground: Color; background: Color }> = {
  dark: { foreground: parseColor("#e5e5e7"), background: parseColor("#000000") },
  light: { foreground: parseColor("#000000"), background: parseColor("#ffffff") },
};

function averageLightness(colors: Color[]): number | undefined {
  // Palette colors 0-15 follow the user's terminal palette, so they say nothing about the theme.
  const fixed = colors.filter((color) => color.kind !== "indexed" || color.index >= 16);
  if (fixed.length === 0) return undefined;
  return fixed.reduce((sum, color) => sum + colorToOklch(color).l, 0) / fixed.length;
}

/** Detect the background a theme is designed for from the lightness of its own colors. */
function detectAppearance(foregrounds: Color[], backgrounds: Color[]): ThemeAppearance | undefined {
  const fg = averageLightness(foregrounds);
  const bg = averageLightness(backgrounds);
  if (fg !== undefined && bg !== undefined) return bg < fg ? "dark" : "light";
  if (bg !== undefined) return bg < 0.5 ? "dark" : "light";
  if (fg !== undefined) return fg > 0.5 ? "dark" : "light";
  return undefined;
}

// ============================================================================
// Theme Class
// ============================================================================

export class Theme {
  readonly name: string;
  readonly sourcePath?: string;
  private mode: TerminalColorMode;
  // Precomputed escape sequences keep fg()/bg() on the render hot path to a lookup and concat.
  private readonly fgAnsi = new Map<ThemeColor, string>();
  private readonly bgAnsi = new Map<ThemeBg, string>();
  // Tokens set to "" have no color of their own; `colors` fills them from the terminal defaults.
  private readonly concreteColors: Partial<Record<ThemeToken, Color>> = {};
  private readonly defaultForegroundTokens: ThemeToken[] = [];
  private readonly defaultBackgroundTokens: ThemeToken[] = [];
  // Foreground tokens rendered faint (SGR 2) on top of their color.
  private readonly dimTokens: ReadonlySet<ThemeColor>;
  private readonly ownAppearance: ThemeAppearance | undefined;
  private resolvedColors: { terminal: TerminalColors; colors: Readonly<Record<ThemeToken, Color>> } | undefined;

  constructor(
    fgColors: Pick<ThemeColorValues<string | number>, ThemeColor>,
    bgColors: Pick<ThemeColorValues<string | number>, ThemeBg>,
    mode: TerminalColorMode,
    options: {
      name: string;
      sourcePath?: string;
      appearance?: ThemeAppearance;
      /** Foreground tokens to render faint (SGR 2). */
      dim?: readonly ThemeColor[];
    },
  ) {
    this.name = options.name;
    this.sourcePath = options.sourcePath;
    this.mode = mode;
    this.dimTokens = new Set(options.dim);
    const { fgColors: foregrounds, bgColors: backgrounds } = splitThemeColors(
      withThemeTokenFallbacks({ ...fgColors, ...bgColors }),
    );
    const concreteForegrounds: Color[] = [];
    const concreteBackgrounds: Color[] = [];
    // Returns the escape sequence for the token's own slot.
    const addToken = (token: ThemeToken, value: string | number, isBackground: boolean): string => {
      if (value === "") {
        (isBackground ? this.defaultBackgroundTokens : this.defaultForegroundTokens).push(token);
        return isBackground ? "\x1b[49m" : "\x1b[39m";
      }
      const color = parseColor(value);
      this.concreteColors[token] = color;
      (isBackground ? concreteBackgrounds : concreteForegrounds).push(color);
      return isBackground ? backgroundAnsi(color, mode) : foregroundAnsi(color, mode);
    };
    for (const [token, value] of Object.entries(foregrounds) as [ThemeColor, string | number][]) {
      this.fgAnsi.set(token, addToken(token, value, false));
    }
    for (const [token, value] of Object.entries(backgrounds) as [ThemeBg, string | number][]) {
      this.bgAnsi.set(token, addToken(token, value, true));
    }
    this.ownAppearance = options.appearance ?? detectAppearance(concreteForegrounds, concreteBackgrounds);
  }

  /**
   * The background the theme is designed for: declared in the theme JSON, detected from its colors,
   * or, for themes without usable colors, the terminal's appearance.
   */
  get appearance(): ThemeAppearance {
    return this.ownAppearance ?? getTerminalTheme();
  }

  /** Color behind transparent terminal cells, used when blending antialiased edges. */
  get defaultBackground(): Color {
    const rgb = terminalColors.background;
    return rgb ? rgbColor(rgb.r, rgb.g, rgb.b) : GUESSED_DEFAULT_COLORS[this.appearance].background;
  }

  /**
   * Concrete colors for all tokens. Tokens set to "" (terminal default) use the terminal's reported
   * default colors, or a guess based on `appearance` when the terminal did not report them. Faint
   * tokens are approximated by mixing their color toward the background.
   */
  get colors(): Readonly<Record<ThemeToken, Color>> {
    const terminal = terminalColors;
    if (this.resolvedColors?.terminal !== terminal) {
      const guess = GUESSED_DEFAULT_COLORS[this.appearance];
      const toColor = (rgb: RgbColor | undefined, fallback: Color) => (rgb ? rgbColor(rgb.r, rgb.g, rgb.b) : fallback);
      const foreground = toColor(terminal.foreground, guess.foreground);
      const background = this.defaultBackground;
      const colors = { ...this.concreteColors };
      for (const token of this.defaultForegroundTokens) colors[token] = foreground;
      for (const token of this.defaultBackgroundTokens) colors[token] = background;
      for (const token of this.dimTokens) {
        const color = colors[token];
        if (color) colors[token] = mixColors(color, background, 0.4);
      }
      this.resolvedColors = { terminal, colors: Object.freeze(colors as Record<ThemeToken, Color>) };
    }
    return this.resolvedColors.colors;
  }

  style(text: string, options: ThemeStyle): string {
    if (!colorEnabled) return text;
    const { fg, bg } = options;
    if (typeof fg === "string" && this.dimTokens.has(fg)) options = { ...options, dim: true };
    return styleTextWithAnsi(
      text,
      fg === undefined
        ? undefined
        : typeof fg === "string"
          ? this.tokenAnsi(this.fgAnsi, fg)
          : foregroundAnsi(fg, this.mode),
      bg === undefined
        ? undefined
        : typeof bg === "string"
          ? this.tokenAnsi(this.bgAnsi, bg)
          : backgroundAnsi(bg, this.mode),
      options,
    );
  }

  fg(color: ThemeColor, text: string): string {
    if (!colorEnabled) return text;
    const ansi = this.tokenAnsi(this.fgAnsi, color);
    if (this.dimTokens.has(color)) return `${ansi}\x1b[2m${text}\x1b[22;39m`;
    return `${ansi}${text}\x1b[39m`;
  }

  bg(color: ThemeBg, text: string): string {
    if (!colorEnabled) return text;
    const ansi = this.tokenAnsi(this.bgAnsi, color);
    return `${ansi}${text}\x1b[49m`;
  }

  private tokenAnsi<T extends ThemeToken>(ansi: Map<T, string>, token: T): string {
    const value = ansi.get(token);
    if (value === undefined) throw new Error(`Unknown theme color: ${token}`);
    return value;
  }

  bold(text: string): string {
    return this.style(text, { bold: true });
  }

  italic(text: string): string {
    return this.style(text, { italic: true });
  }

  underline(text: string): string {
    return this.style(text, { underline: true });
  }

  inverse(text: string): string {
    return this.style(text, { inverse: true });
  }

  strikethrough(text: string): string {
    return this.style(text, { strikethrough: true });
  }

  /** Opening escape sequence for a foreground token. Faint tokens include SGR 2, which `\x1b[22m` closes. */
  getFgAnsi(color: ThemeColor): string {
    const ansi = this.tokenAnsi(this.fgAnsi, color);
    return this.dimTokens.has(color) ? `${ansi}\x1b[2m` : ansi;
  }

  getBgAnsi(color: ThemeBg): string {
    return this.tokenAnsi(this.bgAnsi, color);
  }

  getColorMode(): TerminalColorMode {
    return this.mode;
  }

  getThinkingBorderColor(level: LocalReasoningEffort): (str: string) => string {
    // Map thinking levels to dedicated theme colors
    switch (level) {
      case "none":
        return (str: string) => this.fg("thinkingOff", str);
      case "minimal":
        return (str: string) => this.fg("thinkingMinimal", str);
      case "low":
        return (str: string) => this.fg("thinkingLow", str);
      case "medium":
        return (str: string) => this.fg("thinkingMedium", str);
      case "high":
        return (str: string) => this.fg("thinkingHigh", str);
      case "xhigh":
        return (str: string) => this.fg("thinkingXhigh", str);
      case "max":
        return (str: string) => this.fg("thinkingMax", str);
    }
  }
}

const builtinThemes = new Map<string, ThemeJson>([
  ["dark", { ...dark, appearance: "dark" }],
  ["light", { ...light, appearance: "light" }],
]);
const registeredThemes = new Map<string, Theme>();

export function getAvailableThemes(): string[] {
  const names = [...builtinThemes.keys(), ...registeredThemes.keys()];
  return [SYSTEM_THEME_NAME, ...names.sort((a, b) => a.localeCompare(b))];
}

export function loadCustomThemes(): void {
  registeredThemes.clear();
  const customThemesDir = path.join(resolveRuntimeHome(), "themes");
  let files: fs.Dirent[];
  try {
    files = fs.readdirSync(customThemesDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const themePath = path.join(customThemesDir, file.name);
    try {
      const customTheme = loadThemeFromPath(themePath);
      const name = customTheme.name;
      if (name === SYSTEM_THEME_NAME || builtinThemes.has(name) || registeredThemes.has(name)) continue;
      registeredThemes.set(name, customTheme);
    } catch {
      // An invalid theme must not prevent startup or hide the other themes.
    }
  }
}

function parseThemeJsonContent(label: string, content: string): ThemeJson {
  let json: unknown;
  try {
    json = JSON.parse(stripBom(content));
  } catch (error) {
    throw new Error(`Failed to parse theme ${label}: ${error}`);
  }
  return validateThemeJson(label, json);
}

function splitThemeColors(colors: ResolvedThemeColorValues<string | number>): {
  fgColors: Record<ThemeColor, string | number>;
  bgColors: Record<ThemeBg, string | number>;
} {
  const fgColors = {} as Record<ThemeColor, string | number>;
  const bgColors = {} as Record<ThemeBg, string | number>;
  for (const [key, value] of Object.entries(colors)) {
    if (THEME_TOKENS[key as ThemeToken].slot === "background") {
      bgColors[key as ThemeBg] = value;
    } else {
      fgColors[key as ThemeColor] = value;
    }
  }
  return { fgColors, bgColors };
}

function createTheme(themeJson: ThemeJson, mode?: TerminalColorMode, sourcePath?: string): Theme {
  const colorMode = mode ?? getTerminalColorMode();
  const resolvedColors = withThemeTokenFallbacks(resolveThemeColors(themeJson.colors, themeJson.vars));
  const { fgColors, bgColors } = splitThemeColors(resolvedColors);
  return new Theme(fgColors, bgColors, colorMode, {
    name: themeJson.name,
    sourcePath,
    appearance: themeJson.appearance,
  });
}

/** Generate the system theme from the terminal's reported colors (grayscale while they are pending). */
function createSystemTheme(mode?: TerminalColorMode): Theme {
  const generated = generateSystemThemeColors({
    ...terminalColors,
    saturation: terminalColorsPending ? 0 : 1,
    appearanceHint: getTerminalTheme(),
  });
  const { fgColors, bgColors } = splitThemeColors(withThemeTokenFallbacks(generated.colors));
  return new Theme(fgColors, bgColors, mode ?? getTerminalColorMode(), {
    name: SYSTEM_THEME_NAME,
    appearance: generated.appearance,
    dim: generated.dim,
  });
}

export function loadThemeFromPath(themePath: string, mode?: TerminalColorMode): Theme {
  const content = fs.readFileSync(themePath, "utf-8");
  const themeJson = parseThemeJsonContent(themePath, content);
  return createTheme(themeJson, mode, themePath);
}

function loadTheme(name: string, mode?: TerminalColorMode): Theme {
  // The system theme name is reserved: it takes precedence over custom themes of the same name.
  if (name === SYSTEM_THEME_NAME) return createSystemTheme(mode);
  const registeredTheme = registeredThemes.get(name);
  if (registeredTheme) {
    return registeredTheme;
  }
  const themeJson = builtinThemes.get(name);
  if (!themeJson) throw new Error("Theme not found: " + name);
  return createTheme(themeJson, mode);
}

export function detectColorFgBgTheme(env: NodeJS.ProcessEnv = process.env): TerminalTheme | undefined {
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
export function detectTerminalTheme(
  colors: TerminalColors = {},
  reportedScheme?: TerminalTheme,
  env: NodeJS.ProcessEnv = process.env,
): TerminalTheme {
  const { background, foreground } = colors;
  if (background) return terminalAppearance(background, foreground);
  return reportedScheme ?? detectColorFgBgTheme(env) ?? "dark";
}

/** Whether the terminal is dark or light, from everything it reported so far. See `detectTerminalTheme()`. */
export function getTerminalTheme(): TerminalTheme {
  return detectTerminalTheme(terminalColors, terminalColorScheme);
}

export let theme = createSystemTheme();

export function parseAutoThemeSetting(
  themeSetting: string | undefined,
): { lightTheme: string; darkTheme: string } | undefined {
  if (!themeSetting) return undefined;
  const slashIndex = themeSetting.indexOf("/");
  if (slashIndex === -1 || themeSetting.indexOf("/", slashIndex + 1) !== -1) {
    return undefined;
  }

  const lightTheme = themeSetting.slice(0, slashIndex).trim();
  const darkTheme = themeSetting.slice(slashIndex + 1).trim();
  if (!lightTheme || !darkTheme) {
    return undefined;
  }
  return { lightTheme, darkTheme };
}

export function resolveThemeSetting(
  themeSetting: string | undefined,
  terminalTheme: TerminalTheme,
): string | undefined {
  const autoTheme = parseAutoThemeSetting(themeSetting);
  if (autoTheme) {
    return terminalTheme === "light" ? autoTheme.lightTheme : autoTheme.darkTheme;
  }
  if (themeSetting?.includes("/")) return undefined;
  if (typeof themeSetting === "string") return themeSetting;
  return undefined;
}

let themeWatcher: fs.FSWatcher | undefined;
let themeReloadTimer: NodeJS.Timeout | undefined;

export function setTheme(name: string, onChanged?: () => void): { success: boolean; error?: string } {
  stopThemeWatcher();
  try {
    theme = loadTheme(name);
    if (onChanged) startThemeWatcher(onChanged);
    return { success: true };
  } catch (error) {
    theme = loadTheme(SYSTEM_THEME_NAME);
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function startThemeWatcher(onThemeChangeCallback: () => void): void {
  const themeFile = theme.sourcePath;
  if (!themeFile) return;
  const customThemesDir = path.dirname(themeFile);
  const watchedThemeName = theme.name;
  const watchedFileName = path.basename(themeFile);

  const scheduleReload = () => {
    if (themeReloadTimer) {
      clearTimeout(themeReloadTimer);
    }
    themeReloadTimer = setTimeout(() => {
      themeReloadTimer = undefined;

      // Ignore stale timers after switching themes or stopping the watcher
      if (theme.sourcePath !== themeFile) {
        return;
      }

      // Keep the last successfully loaded theme active if the file is temporarily missing
      if (!fs.existsSync(themeFile)) {
        return;
      }

      try {
        // Reload the theme from disk and refresh the registry cache
        const reloadedTheme = loadThemeFromPath(themeFile);
        if (reloadedTheme.name !== watchedThemeName) return;
        registeredThemes.set(watchedThemeName, reloadedTheme);
        theme = reloadedTheme;
        // Notify callback (to invalidate UI)
        onThemeChangeCallback();
      } catch (_error) {
        // Ignore errors (file might be in invalid state while being edited)
      }
    }, 100);
  };

  themeWatcher =
    watchWithErrorHandler(
      customThemesDir,
      (_eventType, filename) => {
        if (theme.sourcePath !== themeFile) {
          return;
        }
        if (!filename) {
          scheduleReload();
          return;
        }
        if (filename !== watchedFileName) {
          return;
        }
        scheduleReload();
      },
      () => {
        closeWatcher(themeWatcher);
        themeWatcher = undefined;
      },
    ) ?? undefined;
}

export function stopThemeWatcher(): void {
  if (themeReloadTimer) {
    clearTimeout(themeReloadTimer);
    themeReloadTimer = undefined;
  }
  closeWatcher(themeWatcher);
  themeWatcher = undefined;
}

export const accent = (text: string) => theme.fg("accent", text);
export const muted = (text: string) => theme.fg("muted", text);

type CliHighlightTheme = Record<string, (s: string) => string>;

let cachedHighlightThemeFor: Theme | undefined;
let cachedCliHighlightTheme: CliHighlightTheme | undefined;

function buildCliHighlightTheme(t: Theme): CliHighlightTheme {
  return {
    default: (s: string) => t.fg("text", s),
    keyword: (s: string) => t.fg("syntaxKeyword", s),
    built_in: (s: string) => t.fg("syntaxType", s),
    literal: (s: string) => t.fg("syntaxNumber", s),
    number: (s: string) => t.fg("syntaxNumber", s),
    regexp: (s: string) => t.fg("syntaxString", s),
    string: (s: string) => t.fg("syntaxString", s),
    subst: (s: string) => t.fg("text", s),
    comment: (s: string) => t.fg("syntaxComment", s),
    doctag: (s: string) => t.fg("syntaxComment", s),
    meta: (s: string) => t.fg("muted", s),
    function: (s: string) => t.fg("syntaxFunction", s),
    title: (s: string) => t.fg("syntaxFunction", s),
    class: (s: string) => t.fg("syntaxType", s),
    type: (s: string) => t.fg("syntaxType", s),
    tag: (s: string) => t.fg("syntaxPunctuation", s),
    name: (s: string) => t.fg("syntaxKeyword", s),
    attr: (s: string) => t.fg("syntaxVariable", s),
    variable: (s: string) => t.fg("syntaxVariable", s),
    params: (s: string) => t.fg("syntaxVariable", s),
    operator: (s: string) => t.fg("syntaxOperator", s),
    punctuation: (s: string) => t.fg("syntaxPunctuation", s),
    emphasis: (s: string) => t.italic(s),
    strong: (s: string) => t.bold(s),
    link: (s: string) => t.underline(s),
    addition: (s: string) => t.fg("toolDiffAdded", s),
    deletion: (s: string) => t.fg("toolDiffRemoved", s),
  };
}

function getCliHighlightTheme(t: Theme): CliHighlightTheme {
  if (cachedHighlightThemeFor !== t || !cachedCliHighlightTheme) {
    cachedHighlightThemeFor = t;
    cachedCliHighlightTheme = buildCliHighlightTheme(t);
  }
  return cachedCliHighlightTheme;
}

/**
 * Highlight code with syntax coloring based on file extension or language.
 * Returns array of highlighted lines.
 */
export function highlightCode(code: string, lang?: string): string[] {
  // Validate language before highlighting to avoid stderr spam from cli-highlight
  const validLang = lang && supportsLanguage(lang) ? lang : undefined;
  // Skip highlighting when no valid language is specified. cli-highlight's
  // auto-detection is unreliable and can misidentify prose as AppleScript,
  // LiveCodeServer, etc., coloring random English words as keywords.
  if (!validLang) {
    return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
  }
  const opts = {
    language: validLang,
    ignoreIllegals: true,
    theme: getCliHighlightTheme(theme),
  };
  try {
    return highlight(code, opts).split("\n");
  } catch {
    return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
  }
}

/**
 * Highlights code for one owner, such as a tool row, and reuses the last result while the code, the language, the
 * theme and the registered grammars stay the same. Each owner keeps its own highlighter, so cached results live as long
 * as the code they show instead of in a process-wide cache.
 */
export class CodeHighlighter {
  private last?: {
    code: string;
    lang: string | undefined;
    theme: Theme | undefined;
    languageCount: number;
    lines: readonly string[];
  };

  /** Like {@link highlightCode}. The result is shared with later calls, so callers must not modify it. */
  highlight(code: string, lang: string | undefined): readonly string[] {
    // Renderers cannot tell a theme change from any other redraw, so the highlighter checks what its result depends on.
    const currentTheme = theme;
    const languageCount = getHighlightLanguageCount();
    const last = this.last;
    if (
      last?.code === code &&
      last.lang === lang &&
      last.theme === currentTheme &&
      last.languageCount === languageCount
    ) {
      return last.lines;
    }
    const lines = highlightCode(code, lang);
    this.last = { code, lang, theme: currentTheme, languageCount, lines };
    return lines;
  }
}

/**
 * Get language identifier from file path extension.
 */
export function getLanguageFromPath(filePath: string): string | undefined {
  const ext = filePath.split(".").pop()?.toLowerCase();
  if (!ext) return undefined;

  const extToLang: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    py: "python",
    rb: "ruby",
    rs: "rust",
    go: "go",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    dart: "dart",
    groovy: "groovy",
    gradle: "groovy",
    nix: "nix",
    c: "c",
    h: "c",
    cpp: "cpp",
    cc: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    cs: "csharp",
    php: "php",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    fish: "fish",
    ps1: "powershell",
    sql: "sql",
    html: "html",
    htm: "html",
    css: "css",
    scss: "scss",
    sass: "sass",
    less: "less",
    json: "json",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    xml: "xml",
    md: "markdown",
    markdown: "markdown",
    dockerfile: "dockerfile",
    makefile: "makefile",
    cmake: "cmake",
    lua: "lua",
    perl: "perl",
    r: "r",
    scala: "scala",
    clj: "clojure",
    ex: "elixir",
    exs: "elixir",
    erl: "erlang",
    hs: "haskell",
    ml: "ocaml",
    vim: "vim",
    graphql: "graphql",
    proto: "protobuf",
    tf: "hcl",
    hcl: "hcl",
  };

  return extToLang[ext];
}

export function getMarkdownTheme(): MarkdownTheme {
  return {
    heading: (text: string) => theme.fg("mdHeading", text),
    link: (text: string) => theme.fg("mdLink", text),
    linkUrl: (text: string) => theme.fg("mdLinkUrl", text),
    code: (text: string) => theme.fg("mdCode", text),
    codeBlock: (text: string) => theme.fg("mdCodeBlock", text),
    codeBlockBorder: (text: string) => theme.fg("mdCodeBlockBorder", text),
    quote: (text: string) => theme.fg("mdQuote", text),
    quoteBorder: (text: string) => theme.fg("mdQuoteBorder", text),
    hr: (text: string) => theme.fg("mdHr", text),
    listBullet: (text: string) => theme.fg("mdListBullet", text),
    bold: (text: string) => theme.bold(text),
    italic: (text: string) => theme.italic(text),
    underline: (text: string) => theme.underline(text),
    strikethrough: (text: string) => theme.strikethrough(text),
    highlightCode,
  };
}

export function getSelectListTheme(): SelectListTheme {
  return {
    selectedPrefix: (text: string) => theme.fg("accent", text),
    selectedText: (text: string) => theme.fg("accent", text),
    description: (text: string) => theme.fg("muted", text),
    scrollInfo: (text: string) => theme.fg("muted", text),
    noMatch: (text: string) => theme.fg("muted", text),
  };
}

export function getEditorTheme(): EditorTheme {
  return {
    borderColor: (text: string) => theme.fg("borderMuted", text),
    selectList: getSelectListTheme(),
  };
}

export function getSettingsListTheme(): SettingsListTheme {
  return {
    label: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : text),
    value: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
    description: (text: string) => theme.fg("dim", text),
    cursor: theme.fg("accent", "→ "),
    hint: (text: string) => theme.fg("dim", text),
  };
}
