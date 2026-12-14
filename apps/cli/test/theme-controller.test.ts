import { afterEach, describe, expect, it, vi } from "vitest";

import type { TerminalColors, TUI } from "#tui";

import { InteractiveThemeController } from "../src/modes/interactive/theme/theme-controller.ts";
import {
  colorEnabled,
  setTheme,
  stopThemeWatcher,
  setTerminalColorScheme,
  setTerminalColors,
  type TerminalTheme,
  theme,
} from "../src/modes/interactive/theme/theme.ts";

const DARK: TerminalColors = { foreground: { r: 248, g: 248, b: 242 }, background: { r: 40, g: 42, b: 54 } };
const LIGHT: TerminalColors = { foreground: { r: 30, g: 30, b: 30 }, background: { r: 250, g: 250, b: 250 } };

type ColorQueryOptions = { timeoutMs: number; onLateReply?: (colors: TerminalColors) => void };

function createUi() {
  const queryTerminalColors = vi.fn(async (_options: ColorQueryOptions): Promise<TerminalColors> => ({}));
  const setTerminalColorSchemeNotifications = vi.fn();
  let terminalColorSchemeListener: ((terminalTheme: TerminalTheme) => void) | undefined;
  const unsubscribeTerminalColorScheme = vi.fn();
  const ui = {
    invalidate: vi.fn(),
    requestRender: vi.fn(),
    setTerminalColorSchemeNotifications,
    onTerminalColorSchemeChange: vi.fn((listener: (terminalTheme: TerminalTheme) => void) => {
      terminalColorSchemeListener = listener;
      return unsubscribeTerminalColorScheme;
    }),
    queryTerminalColors,
  } as unknown as TUI;
  return {
    ui,
    queryTerminalColors,
    setTerminalColorSchemeNotifications,
    unsubscribeTerminalColorScheme,
    emitTerminalColorScheme: (terminalTheme: TerminalTheme) => terminalColorSchemeListener?.(terminalTheme),
  };
}

function createController(ui: TUI, setting = "system") {
  const controller = new InteractiveThemeController(ui, {
    getThemeSetting: () => setting,
    showError: vi.fn(),
    onChanged: vi.fn(),
  });
  controller.rebindTui();
  return controller;
}

afterEach(() => {
  setTerminalColors({});
  setTerminalColorScheme(undefined);
  stopThemeWatcher();
  setTheme("dark");
  vi.unstubAllEnvs();
});

describe.skipIf(!colorEnabled)("InteractiveThemeController", () => {
  it("applies the theme immediately and lets startup wait for the colors", async () => {
    const { ui, queryTerminalColors } = createUi();
    let answer: (colors: TerminalColors) => void = () => {};
    queryTerminalColors.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const controller = createController(ui);

    // Grayscale until the terminal answers.
    expect(theme.name).toBe("system");
    expect(theme.getFgAnsi("error")).toBe("\x1b[39m");

    answer(DARK);
    await controller.waitForTerminalColors();
    expect(theme.getFgAnsi("error")).toMatch(/^\x1b\[38;/);
  });

  it("falls back to palette indices, then applies colors that arrive after the timeout", async () => {
    const { ui, queryTerminalColors } = createUi();
    let lateReply: (colors: TerminalColors) => void = () => {};
    queryTerminalColors.mockImplementation(async (options) => {
      lateReply = options.onLateReply!;
      return {};
    });
    const controller = createController(ui);
    await controller.waitForTerminalColors();
    expect(theme.getFgAnsi("error")).toBe("\x1b[38;5;1m");

    lateReply(DARK);
    expect(theme.colors.error.kind).toBe("rgb");
  });

  it("re-queries the colors on appearance changes and lets them decide", async () => {
    const { ui, queryTerminalColors, setTerminalColorSchemeNotifications, emitTerminalColorScheme } = createUi();
    queryTerminalColors.mockResolvedValue(LIGHT);
    const controller = createController(ui, "light/dark");
    expect(setTerminalColorSchemeNotifications).toHaveBeenCalledWith(true);
    await controller.waitForTerminalColors();
    expect(theme.name).toBe("light");

    queryTerminalColors.mockResolvedValue(DARK);
    // The report says light, but the terminal renders dark.
    emitTerminalColorScheme("light");
    await controller.waitForTerminalColors();
    expect(theme.name).toBe("dark");
  });

  it("uses the reported scheme for the system theme when the terminal reports no colors", async () => {
    vi.stubEnv("COLORFGBG", "");
    const { ui, emitTerminalColorScheme } = createUi();
    const controller = createController(ui);
    await controller.waitForTerminalColors();
    expect(theme.appearance).toBe("dark");

    emitTerminalColorScheme("light");
    expect(theme.appearance).toBe("light");
    expect(controller.getTerminalTheme()).toBe("light");
  });

  it("re-renders only when the reported colors change", async () => {
    const { ui, queryTerminalColors } = createUi();
    const controller = createController(ui, "dark");
    const query = async (colors: TerminalColors) => {
      queryTerminalColors.mockResolvedValue(colors);
      controller.applyFromSettings();
      await controller.waitForTerminalColors();
    };

    await query(DARK);
    // A timeout keeps the known colors; erasing them would count as a change and re-render.
    await query({});
    await query(structuredClone(DARK));
    expect(ui.requestRender).toHaveBeenCalledOnce();
  });

  it("disables terminal appearance updates when disposed", async () => {
    const { ui, setTerminalColorSchemeNotifications, unsubscribeTerminalColorScheme } = createUi();
    const controller = createController(ui, "light/dark");
    await controller.waitForTerminalColors();

    controller.dispose();

    expect(setTerminalColorSchemeNotifications).toHaveBeenLastCalledWith(false);
    expect(unsubscribeTerminalColorScheme).toHaveBeenCalledOnce();
  });

  it("keeps previews through late color replies and restores the live theme on cancel", async () => {
    const { ui, queryTerminalColors } = createUi();
    const controller = createController(ui);
    controller.preview("dark");
    await controller.waitForTerminalColors();
    expect(theme.name).toBe("dark");
    const late = queryTerminalColors.mock.calls[0]![0].onLateReply!;
    late(LIGHT);
    expect(theme.name).toBe("dark");
    controller.preview("system");
    expect(theme.name).toBe("system");
    expect(theme.appearance).toBe("light");
    vi.mocked(ui.invalidate).mockClear();
    late(DARK);
    expect(theme.appearance).toBe("dark");
    expect(ui.invalidate).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("keeps earlier background reports and ignores replies from a disposed renderer", async () => {
    const { ui, queryTerminalColors } = createUi();
    queryTerminalColors.mockResolvedValueOnce(LIGHT).mockResolvedValueOnce({ foreground: DARK.foreground });
    const controller = createController(ui, "light/dark");
    await controller.waitForTerminalColors();
    expect(theme.name).toBe("light");
    controller.applyFromSettings();
    await controller.waitForTerminalColors();
    expect(theme.name).toBe("light");
    const late = queryTerminalColors.mock.calls.at(-1)![0].onLateReply!;
    controller.dispose();
    late(DARK);
    expect(theme.name).toBe("light");
  });
});
