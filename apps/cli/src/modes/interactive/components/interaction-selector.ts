import { Container, getKeybindings, Spacer, Text, truncateToWidth, type TuiMouseEvent } from "#tui";

import { safeText } from "../../../core/messages.ts";
import { theme, type ThemeColor } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyDisplayText, rawKeyHint } from "./keybinding-hints.ts";

export interface Picker {
  title: string;
  prompt?: string;
  detail?: string;
  items: readonly { label: string; detail?: string; labelColor?: ThemeColor }[];
  selected: number;
  choose(index: number): void;
  cancel?(): void;
}

export class InteractionSelectorComponent {
  private readonly content = new Container();
  readonly capturesViewportInput = true;
  private selectedIndex: number;
  private readonly border = new DynamicBorder();
  private readonly options: Picker["items"];
  private offset = 0;
  private pageSize = 1;
  private revealSelection = false;

  constructor(
    picker: Picker,
    private readonly onSelectCallback: (index: number) => void,
    private readonly onCancelCallback: () => void,
    private readonly onToggleToolsExpanded: () => void,
    private readonly availableRows: (width: number) => number,
  ) {
    this.selectedIndex = picker.selected;
    this.options = picker.items.map(({ label, detail, labelColor }) => ({
      label: safeText(label),
      detail: detail && safeText(detail),
      labelColor,
    }));
    this.content.addChild(new Text(theme.fg("accent", theme.bold(safeText(picker.title))), 1, 0));
    for (const paragraph of [picker.prompt, picker.detail]) {
      if (!paragraph) continue;
      this.content.addChild(new Spacer(1));
      this.content.addChild(new Text(theme.fg("text", safeText(paragraph)), 1, 0));
    }
    this.content.addChild(new Spacer(1));
  }

  invalidate() {
    this.content.invalidate();
  }
  render(width: number) {
    const body = this.content.render(width);
    const choices: string[] = [];
    let selectedRow = 0;
    for (const [index, { label, detail, labelColor }] of this.options.entries()) {
      const selected = index === this.selectedIndex;
      if (selected) selectedRow = choices.length;
      const color = selected ? "accent" : "text";
      const prefix = selected ? "→ " : "  ";
      const description = detail ? "  " + detail : "";
      const text = labelColor
        ? theme.fg(color, prefix) + theme.fg(labelColor, label) + theme.fg(color, description)
        : theme.fg(color, prefix + label + description);
      choices.push(...new Text(text, 1, 0).render(width));
    }
    const rows = Math.max(3, this.availableRows(width));
    const border = rows >= 7 ? this.border.render(width) : [];
    const room = rows - 2 * border.length - 1;
    // Pin choices below the details. On very small displays or with long
    // option descriptions, scroll the entire prompt and reveal the active row.
    const pin = choices.length < room;
    const lines = pin ? body : [...body, ...choices];
    this.pageSize = room - (pin ? choices.length : 0);
    const max = Math.max(0, lines.length - this.pageSize);
    if (!pin && this.revealSelection) this.offset = body.length + selectedRow;
    this.revealSelection = false;
    this.offset = Math.max(0, Math.min(this.offset, max));
    const page = lines.slice(this.offset, this.offset + this.pageSize);
    const scroll = max
      ? keyDisplayText("tui.select.pageUp") +
        "/" +
        keyDisplayText("tui.select.pageDown") +
        ` ${this.offset + 1}–${this.offset + page.length}/${lines.length}  `
      : "";
    const hint =
      scroll +
      rawKeyHint("↑↓", "navigate") +
      "  " +
      keyHint("tui.select.confirm", "select") +
      "  " +
      keyHint("tui.select.cancel", "cancel");
    return [...border, ...page, ...(pin ? choices : []), truncateToWidth(hint, width), ...border];
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "wheel" || !event.wheelDelta) return;
    this.offset += event.wheelDelta;
    return { handled: true };
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings();
    if (kb.matches(keyData, "app.tools.expand")) {
      this.onToggleToolsExpanded();
    } else if (kb.matches(keyData, "tui.select.pageUp")) {
      this.offset -= this.pageSize;
    } else if (kb.matches(keyData, "tui.select.pageDown")) {
      this.offset += this.pageSize;
    } else if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.revealSelection = true;
    } else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
      this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
      this.revealSelection = true;
    } else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
      const option = this.options[this.selectedIndex];
      if (option?.label || option?.detail) this.onSelectCallback(this.selectedIndex);
    } else if (kb.matches(keyData, "tui.select.cancel")) {
      this.onCancelCallback();
    }
  }
}
