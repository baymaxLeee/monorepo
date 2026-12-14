import { afterEach, describe, expect, it, vi } from "vitest";

import { setKeybindings, KeybindingsManager, TuiMainScreen, ProcessTerminal } from "#tui";

import { KEYBINDINGS, keybindings } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { getEditorTheme } from "../src/modes/interactive/theme/theme.ts";

afterEach(() => {
  setKeybindings(keybindings);
});

describe("CustomEditor prompt history keybindings", () => {
  it("gives an explicit history binding precedence over model cycling", () => {
    const keybindings = new KeybindingsManager(KEYBINDINGS, {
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
    const keybindings = new KeybindingsManager(KEYBINDINGS, {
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
