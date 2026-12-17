import { Container, Markdown, Spacer } from "#tui";

import type { KeybindingsManager } from "../../../core/keybindings.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText } from "./keybinding-hints.ts";
import { ThemedText } from "./themed-text.ts";

export function hotkeysView(keybindings: KeybindingsManager) {
  const content = new Container();
  // Navigation keybindings
  const cursorUp = keyDisplayText("tui.editor.cursorUp");
  const cursorDown = keyDisplayText("tui.editor.cursorDown");
  const cursorLeft = keyDisplayText("tui.editor.cursorLeft");
  const cursorRight = keyDisplayText("tui.editor.cursorRight");
  const cursorWordLeft = keyDisplayText("tui.editor.cursorWordLeft");
  const cursorWordRight = keyDisplayText("tui.editor.cursorWordRight");
  const cursorLineStart = keyDisplayText("tui.editor.cursorLineStart");
  const cursorLineEnd = keyDisplayText("tui.editor.cursorLineEnd");
  const jumpForward = keyDisplayText("tui.editor.jumpForward");
  const jumpBackward = keyDisplayText("tui.editor.jumpBackward");
  const pageUp = keyDisplayText("tui.editor.pageUp");
  const pageDown = keyDisplayText("tui.editor.pageDown");

  // Editing keybindings
  const submit = keyDisplayText("tui.input.submit");
  const newLine = keyDisplayText("tui.input.newLine");
  const deleteWordBackward = keyDisplayText("tui.editor.deleteWordBackward");
  const deleteWordForward = keyDisplayText("tui.editor.deleteWordForward");
  const deleteToLineStart = keyDisplayText("tui.editor.deleteToLineStart");
  const deleteToLineEnd = keyDisplayText("tui.editor.deleteToLineEnd");
  const yank = keyDisplayText("tui.editor.yank");
  const yankPop = keyDisplayText("tui.editor.yankPop");
  const undo = keyDisplayText("tui.editor.undo");
  const tab = keyDisplayText("tui.input.tab");
  const cancelAutocomplete = keyDisplayText("tui.select.cancel");

  // App keybindings
  const interrupt = keyDisplayText("app.interrupt");
  const clear = keyDisplayText("app.clear");
  const exit = keyDisplayText("app.exit");
  const suspend = keyDisplayText("app.suspend");
  const cycleThinkingLevel = keyDisplayText("app.thinking.cycle");
  const cycleModelForward = keyDisplayText("app.model.cycleForward");
  const selectModel = keyDisplayText("app.model.select");
  const expandTools = keyDisplayText("app.tools.expand");
  const toggleThinking = keyDisplayText("app.thinking.toggle");
  const externalEditor = keyDisplayText("app.editor.external");
  const cycleModelBackward = keyDisplayText("app.model.cycleBackward");
  const copyMessage = keyDisplayText("app.message.copy");
  const followUp = keyDisplayText("app.message.followUp");
  const pasteImage = keyDisplayText("app.clipboard.pasteImage");

  let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${followUp}\` | Queue follow-up after the current turn |
| \`${newLine}\` | New line |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${cancelAutocomplete}\` | Cancel autocomplete |
| \`${interrupt}\` | Stop current turn |
| \`${clear}\` | Clear draft / choose task action while running / press twice to exit when idle |
| \`${exit}\` | Exit (when editor is empty) |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
| \`${cycleModelForward}\` / \`${cycleModelBackward}\` | Cycle models |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle turn and tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${externalEditor}\` | Edit message in external editor |
| \`${copyMessage}\` | Copy selection or last assistant message |
| \`${pasteImage}\` | Paste files on macOS, images, or text from clipboard |
| \`/\` | Slash commands |
`;

  for (const action of ["app.session.new", "app.session.tree", "app.session.fork", "app.session.resume"] as const) {
    const keyDisplay = keyDisplayText(action);
    const description = keybindings.getDefinition(action).description;
    if (keyDisplay) hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
  }
  content.addChild(new Spacer(1));
  content.addChild(new DynamicBorder());
  content.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
  content.addChild(new Spacer(1));
  content.addChild(new Markdown(hotkeys.trim(), 1, 1, getMarkdownTheme()));
  content.addChild(new DynamicBorder());
  return content;
}
