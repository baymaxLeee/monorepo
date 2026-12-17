import { Container, SelectList, Spacer, TruncatedText } from "#tui";

import { getSelectListTheme, theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";
import { ThemedText } from "./themed-text.ts";

const actions = [
  { value: "cancel", label: "1. Cancel task", description: "Stop the current task and stay in Comer" },
  { value: "background", label: "2. Run in background", description: "Exit Comer and leave the task running" },
  { value: "exit", label: "3. Cancel and exit", description: "Stop the current task and exit Comer" },
] as const;
export type RunningTaskAction = (typeof actions)[number]["value"];

class TaskList extends SelectList {
  override handleInput(key: string) {
    const item = /^[1-9]$/.test(key) && actions[Number(key) - 1];
    if (item) this.onSelect?.(item);
    else super.handleInput(key);
  }
}

export function runningTaskSelector(choose: (action: RunningTaskAction) => void, cancel: () => void) {
  const component = new Container();
  const focus = new TaskList([...actions], actions.length, getSelectListTheme(), {
    minPrimaryColumnWidth: 1,
    maxPrimaryColumnWidth: 32,
  });
  focus.onSelect = (item) => choose(item.value as RunningTaskAction);
  focus.onCancel = cancel;
  component.addChild(new DynamicBorder());
  component.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "Task is still running")), 2, 0));
  component.addChild(new ThemedText(() => theme.fg("muted", "Choose what happens to the current task."), 2, 0));
  component.addChild(new Spacer(1));
  component.addChild(focus);
  component.addChild(new Spacer(1));
  const hint = [
    rawKeyHint("↑↓", "move"),
    keyHint("tui.select.confirm", "select"),
    keyHint("tui.select.cancel", "back"),
  ];
  component.addChild(new TruncatedText(hint.join("  "), 2, 0));
  component.addChild(new DynamicBorder());
  return { component, focus };
}
