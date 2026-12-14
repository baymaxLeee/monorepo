import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CURSOR_MARKER,
  setKeybindings,
  TuiMainScreen,
  ProcessTerminal,
  stripTerminalSequences,
  visibleWidth,
} from "#tui";

import { KeybindingsManager } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { getEditorTheme } from "../src/modes/interactive/theme/theme.ts";

const keybindings = new KeybindingsManager();
setKeybindings(keybindings);

afterEach(() => {
  setKeybindings(keybindings);
});

it("keeps the prompt outside the draft, including cursor placement, wrapping and mouse input", () => {
  const screen = new TuiMainScreen(new ProcessTerminal());
  vi.spyOn(screen, "requestRender").mockImplementation(() => {});
  const editor = new CustomEditor(screen, getEditorTheme(), keybindings);
  editor.focused = true;
  const empty = editor.render(12)[1]!;
  expect(visibleWidth(empty.slice(0, empty.indexOf(CURSOR_MARKER)))).toBe(2);
  const draft = "你好世界abcdef\n下一行";
  editor.setText(draft);
  for (const padding of [0, 1, 3, 0]) {
    editor.setPaddingX(padding);
    const lines = editor.render(12);
    expect(lines.filter((line) => stripTerminalSequences(line).startsWith(">"))).toHaveLength(1);
    for (const line of lines) expect(visibleWidth(line)).toBe(12);
  }
  editor.handleMouse({
    type: "click",
    button: "left",
    x: 4,
    y: 1,
    screenX: 4,
    screenY: 1,
    width: 12,
    height: 5,
    shift: false,
    alt: false,
    ctrl: false,
  });
  expect(editor.getCursor()).toEqual({ line: 0, col: 1 });
  expect(editor.getExpandedText()).toBe(draft);
  const submit = vi.fn();
  editor.onSubmit = submit;
  editor.handleInput("\r");
  expect(submit).toHaveBeenCalledExactlyOnceWith(draft);
});

describe("CustomEditor prompt history keybindings", () => {
  it("gives an explicit history binding precedence over model cycling", () => {
    const keybindings = new KeybindingsManager({
      "tui.editor.historyPrevious": "ctrl+p",
      "tui.editor.historyNext": "ctrl+n",
    });
    setKeybindings(keybindings);
    const screen = new TuiMainScreen(new ProcessTerminal());
    vi.spyOn(screen, "requestRender").mockImplementation(() => {});
    const editor = new CustomEditor(screen, getEditorTheme(), keybindings);
    let modelCycles = 0;
    editor.onAction("app.model.cycleForward", () => {
      modelCycles++;
    });
    editor.addToHistory("previous prompt");
    editor.setText("draft");

    editor.handleInput("\x10"); // Ctrl+P
    expect(editor.getText()).toBe("previous prompt");
    expect(modelCycles).toBe(0);

    editor.handleInput("\x0e"); // Ctrl+N
    expect(editor.getText()).toBe("draft");
  });
});

describe("CustomEditor selection page keybindings", () => {
  it("pages an open autocomplete menu before pasting an image with the same key", async () => {
    const keybindings = new KeybindingsManager({
      "tui.select.pageDown": "ctrl+v",
      "app.clipboard.pasteImage": "ctrl+v",
    });
    setKeybindings(keybindings);
    const screen = new TuiMainScreen(new ProcessTerminal());
    vi.spyOn(screen, "requestRender").mockImplementation(() => {});
    const editor = new CustomEditor(screen, getEditorTheme(), keybindings);
    let pastes = 0;
    editor.onPasteImage = () => {
      pastes++;
    };
    let submitted = "";
    editor.onSubmit = (text) => {
      submitted = text;
    };
    editor.setAutocompleteProvider({
      getSuggestions: async () => ({
        items: Array.from({ length: 12 }, (_, index) => ({
          value: `/command-${index}`,
          label: `command-${index}`,
        })),
        prefix: "/",
      }),
      applyCompletion: (lines, cursorLine, _cursorCol, item) => ({
        lines: lines.map((line, index) => (index === cursorLine ? item.value : line)),
        cursorLine,
        cursorCol: item.value.length,
      }),
    });

    editor.handleInput("/");
    await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
    editor.handleInput("\x16"); // Ctrl+V
    editor.handleInput("\r");

    expect(pastes).toBe(0);
    expect(submitted).toBe("/command-5");

    editor.handleInput("\x16"); // Ctrl+V with autocomplete closed pastes again
    expect(pastes).toBe(1);
  });
});
