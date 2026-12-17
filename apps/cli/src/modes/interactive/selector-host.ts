import { Container, getKeybindings, type Component, type TUI } from "#tui";

import { ThemedText } from "./components/themed-text.ts";
import { theme } from "./theme/theme.ts";

type Done = (action?: () => void) => void;
type Selector = { component: Component; focus: Component; dispose?: () => void };

export class LoadingSelector extends ThemedText {
  readonly capturesViewportInput = true;
  constructor(
    message: string,
    readonly handleInput: (key: string) => void,
  ) {
    super(() => theme.fg("muted", message), 0, 1);
  }
}

// A selector temporarily owns the editor dock. Replacing or closing it ends
// all reads started by that selector and invalidates its completion callback.
export class SelectorHost {
  readonly dock = new Container();
  interaction?: string;
  runningTurn?: string;
  private active?: { controller: AbortController; dispose?: () => void };

  constructor(
    private readonly ui: TUI,
    private readonly editor: Component,
    private readonly beforeOpen: () => void,
    private readonly idle: () => void,
  ) {
    this.dock.addChild(editor);
  }

  get busy() {
    return !!this.active;
  }

  dispose() {
    const active = this.active;
    this.active = undefined;
    this.runningTurn = undefined;
    active?.controller.abort();
    active?.dispose?.();
    this.dock.clear();
  }

  private mount(component: Component, focus: Component) {
    this.dock.addChild(component);
    this.ui.setFocus(focus);
    this.ui.requestRender();
  }

  dismiss() {
    this.dispose();
    this.interaction = undefined;
    this.mount(this.editor, this.editor);
  }

  show(create: (done: Done, signal: AbortSignal) => Selector) {
    this.beforeOpen();
    const controller = new AbortController();
    const done: Done = (action) => {
      if (controller.signal.aborted) return;
      const interaction = this.interaction;
      this.dismiss();
      action?.();
      if (this.busy) this.interaction = interaction;
      else this.idle();
    };
    const created = create(done, controller.signal);
    this.dispose();
    this.active = { controller, dispose: created.dispose };
    this.mount(created.component, created.focus);
  }

  load(message: string, work: (signal: AbortSignal) => Promise<void>, failed: (error: unknown) => void) {
    this.show((done, signal) => {
      const component = new LoadingSelector(message, (key) => {
        if (getKeybindings().matches(key, "tui.select.cancel")) done();
      });
      void work(signal).catch((error: unknown) => done(() => failed(error)));
      return { component, focus: component };
    });
  }
}
