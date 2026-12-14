import { Container, type Focusable, getKeybindings, Input, Spacer, Text } from "#tui";

import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

export class InteractionInputComponent extends Container implements Focusable {
  private input: Input;
  // Focusable implementation - propagate to input for IME cursor positioning
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  constructor(
    title: string,
    private readonly onSubmitCallback: (value: string) => void,
    private readonly onCancelCallback: () => void,
    description?: string,
  ) {
    super();
    this.addChild(new DynamicBorder());
    this.addChild(new Spacer(1));

    const titleText = new Text(theme.fg("accent", title), 1, 0);
    this.addChild(titleText);
    if (description) {
      this.addChild(new Spacer(1));
      this.addChild(new Text(theme.fg("text", description), 1, 0));
    }
    this.addChild(new Spacer(1));

    this.input = new Input();
    this.addChild(this.input);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(`${keyHint("tui.select.confirm", "submit")}  ${keyHint("tui.select.cancel", "cancel")}`, 1, 0),
    );
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder());
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings();
    if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
      const value = this.input.getValue().trim();
      if (value) this.onSubmitCallback(value);
    } else if (kb.matches(keyData, "tui.select.cancel")) {
      this.onCancelCallback();
    } else {
      this.input.handleInput(keyData);
    }
  }
}
