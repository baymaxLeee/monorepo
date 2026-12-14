import { afterEach, describe, expect, it, vi } from "vitest";

import { setKeybindings, type TUI, visibleWidth, stripTerminalSequences as stripAnsi } from "#tui";

import { KeybindingsManager } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { WorkingStatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import { getEditorTheme, setTheme, theme, colorEnabled } from "../src/modes/interactive/theme/theme.ts";

const keybindings = new KeybindingsManager();
setKeybindings(keybindings);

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

  it("omits the interrupt hint when the user disables the binding", () => {
    vi.useFakeTimers();
    const tui = { requestRender: vi.fn() } as unknown as TUI;
    const indicator = new WorkingStatusIndicator(tui, "Working", undefined, () => Date.now());
    setKeybindings(new KeybindingsManager({ "app.interrupt": [] }));
    try {
      expect(stripAnsi(indicator.renderInBorder(80))).toBe("⠋ Working (0s)");
    } finally {
      setKeybindings(keybindings);
      indicator.dispose();
    }
  });

  it("fits a long-running turn next to the editor scroll indicator and keeps time on narrow screens", () => {
    vi.useFakeTimers();
    const tui = { requestRender: vi.fn(), terminal: { rows: 10 } } as unknown as TUI;
    const editor = new CustomEditor(tui, getEditorTheme(), keybindings, { embedWorkingStatus: true });
    let startedAt = Date.now() + 500;
    const indicator = new WorkingStatusIndicator(tui, "Working", undefined, () => startedAt);
    editor.setWorkingStatusIndicator(indicator);
    try {
      expect(stripAnsi(editor.render(60)[0]!)).toContain("Working (0s • esc to interrupt)");
      startedAt = Date.now() - 3_601_000;
      expect(stripAnsi(editor.render(18)[0]!)).toContain("⠋ 1h 0m 1s");
      editor.setText("1\n2\n3\n4\n5\n6\n7");
      const border = editor.render(80)[0]!;
      expect(stripAnsi(border)).toMatch(/Working \(1h 0m 1s\).*↑ 2 more/);
      expect(visibleWidth(border)).toBe(80);
    } finally {
      indicator.dispose();
    }
  });
});
