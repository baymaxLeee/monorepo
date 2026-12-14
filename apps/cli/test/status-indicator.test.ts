import { afterEach, describe, expect, it, vi } from "vitest";

import { type TUI, visibleWidth, stripTerminalSequences as stripAnsi } from "#tui";

import { keybindings } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { WorkingStatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import { getEditorTheme, setTheme, theme, colorEnabled } from "../src/modes/interactive/theme/theme.ts";

describe("status indicators", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the top border unchanged unless the editor opts in", () => {
    setTheme("dark");
    const tui = {
      requestRender: vi.fn(),
      terminal: { rows: 10 },
    } as unknown as TUI;
    const editor = new CustomEditor(tui, getEditorTheme(), keybindings);
    const indicator = new WorkingStatusIndicator(tui, "Working");
    editor.setWorkingStatusIndicator(indicator);

    expect(stripAnsi(editor.render(20)[0]!)).toBe("─".repeat(20));
    const standaloneLine = indicator.render(20)[1]!;
    if (colorEnabled) expect(standaloneLine).toContain(theme.getFgAnsi("accent"));
    if (colorEnabled) expect(standaloneLine).toContain(theme.getFgAnsi("muted"));
    indicator.dispose();
  });

  it("embeds the working indicator when the editor opts in", () => {
    setTheme("dark");
    const tui = {
      requestRender: vi.fn(),
      terminal: { rows: 10 },
    } as unknown as TUI;
    const editor = new CustomEditor(tui, getEditorTheme(), keybindings, {
      embedWorkingStatus: true,
    });
    expect(editor.embedWorkingStatus).toBe(true);
    editor.borderColor = theme.getThinkingBorderColor("high");
    const indicator = new WorkingStatusIndicator(tui, "Working", (text) => editor.borderColor(text));
    editor.setWorkingStatusIndicator(indicator);

    const topBorder = editor.render(20)[0]!;
    expect(stripAnsi(topBorder)).toBe("── ⠋ Working ───────");
    expect(visibleWidth(topBorder)).toBe(20);
    if (colorEnabled) expect(topBorder.split(theme.getFgAnsi("thinkingHigh"))).toHaveLength(5);
    indicator.dispose();
  });
});
