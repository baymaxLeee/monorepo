import { Container, getKeybindings, Spacer, Text } from "#tui";

import { safeText } from "../../../core/messages.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

export interface Picker {
  title: string;
  prompt?: string;
  detail?: string;
  items: readonly { label: string; detail?: string }[];
  selected: number;
  choose(index: number): void;
  cancel?(): void;
}

export class InteractionSelectorComponent extends Container {
  readonly capturesViewportInput = true;
  private options: string[];
  private selectedIndex: number;
  private listContainer: Container;
  constructor(
    picker: Picker,
    private readonly onSelectCallback: (index: number) => void,
    private readonly onCancelCallback: () => void,
    private readonly onToggleToolsExpanded: () => void,
  ) {
    super();
    const title = safeText(picker.title);
    this.options = picker.items.map(({ label, detail }) => safeText(detail ? `${label}  ${detail}` : label));
    this.selectedIndex = picker.selected;
    this.addChild(new DynamicBorder());
    this.addChild(new Spacer(1));

    const titleText = new Text(theme.fg("accent", theme.bold(title)), 1, 0);
    this.addChild(titleText);
    if (picker.prompt) {
      this.addChild(new Spacer(1));
      this.addChild(new Text(theme.fg("text", safeText(picker.prompt)), 1, 0));
    }
    this.addChild(new Spacer(1));

    this.listContainer = new Container();
    this.addChild(this.listContainer);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(
        rawKeyHint("↑↓", "navigate") +
          "  " +
          keyHint("tui.select.confirm", "select") +
          "  " +
          keyHint("tui.select.cancel", "cancel"),
        1,
        0,
      ),
    );
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder());

    this.updateList();
  }

  private updateList(): void {
    this.listContainer.clear();

    const maxVisible = 10;
    // Center the window on the selection, then clamp it to the list boundaries.
    const startIndex = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.options.length - maxVisible),
    );
    const endIndex = Math.min(startIndex + maxVisible, this.options.length);

    for (let i = startIndex; i < endIndex; i++) {
      const isSelected = i === this.selectedIndex;
      const text = isSelected
        ? theme.fg("accent", "→ ") + theme.fg("accent", this.options[i]!)
        : `  ${theme.fg("text", this.options[i]!)}`;
      this.listContainer.addChild(new Text(text, 1, 0));
    }

    if (startIndex > 0 || endIndex < this.options.length) {
      const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${this.options.length})`);
      this.listContainer.addChild(new Text(scrollInfo, 0, 0));
    }
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings();
    if (kb.matches(keyData, "app.tools.expand")) {
      this.onToggleToolsExpanded?.();
    } else if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.updateList();
    } else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
      this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
      this.updateList();
    } else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
      const selected = this.options[this.selectedIndex];
      if (selected) this.onSelectCallback(this.selectedIndex);
    } else if (kb.matches(keyData, "tui.select.cancel")) {
      this.onCancelCallback();
    }
  }
}
