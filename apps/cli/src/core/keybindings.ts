import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveRuntimeHome } from "@repo/runtime-local/home";

import {
  type KeybindingDefinitions,
  type KeybindingsConfig,
  KeybindingsManager as TuiKeybindingsManager,
  TUI_KEYBINDINGS,
} from "#tui";

import { stripBom } from "../utils/text.ts";
import { KeybindingValueSchema } from "./key-id-schema.ts";

const APP_KEYBINDINGS = {
  "app.interrupt": { defaultKeys: "escape", description: "Cancel or abort" },
  "app.clear": { defaultKeys: "ctrl+c", description: "Clear editor" },
  "app.exit": { defaultKeys: "ctrl+d", description: "Exit when editor is empty" },
  "app.suspend": {
    defaultKeys: "ctrl+z",
    description: "Suspend to background",
  },
  "app.thinking.cycle": {
    defaultKeys: "shift+tab",
    description: "Cycle thinking level",
  },
  "app.model.cycleForward": {
    defaultKeys: "ctrl+p",
    description: "Cycle to next model",
  },
  "app.model.cycleBackward": {
    defaultKeys: "shift+ctrl+p",
    description: "Cycle to previous model",
  },
  "app.model.select": { defaultKeys: "ctrl+l", description: "Open model selector" },
  "app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
  "app.thinking.toggle": {
    defaultKeys: "ctrl+t",
    description: "Toggle thinking blocks",
  },
  "app.message.followUp": {
    defaultKeys: "alt+enter",
    description: "Queue follow-up message",
  },
  "app.session.new": { defaultKeys: [], description: "Start a new session" },
  "app.session.tree": { defaultKeys: [], description: "Open session tree" },
  "app.session.fork": { defaultKeys: [], description: "Fork current session" },
  "app.session.resume": { defaultKeys: [], description: "Resume a session" },
  "app.session.delete": {
    defaultKeys: "ctrl+d",
    description: "Delete session",
  },
  "app.session.deleteNoninvasive": {
    defaultKeys: "ctrl+backspace",
    description: "Delete session when query is empty",
  },
  "app.session.toggleNamedFilter": {
    defaultKeys: "ctrl+n",
    description: "Toggle named session filter",
  },
  "app.editor.external": {
    defaultKeys: "ctrl+g",
    description: "Open external editor",
  },
  "app.message.copy": {
    defaultKeys: "ctrl+x",
    description: "Copy selection or last assistant message",
  },
  "app.clipboard.pasteImage": {
    defaultKeys: "ctrl+v",
    description: "Paste files on macOS, images, or text from clipboard",
  },
  "app.tree.foldOrUp": {
    defaultKeys: ["alt+left", "ctrl+left"],
    description: "Fold tree branch or move up",
  },
  "app.tree.unfoldOrDown": {
    defaultKeys: ["alt+right", "ctrl+right"],
    description: "Unfold tree branch or move down",
  },
  "app.models.enableAll": {
    defaultKeys: "ctrl+a",
    description: "Enable all models",
  },
  "app.models.clearAll": {
    defaultKeys: "ctrl+x",
    description: "Clear all models",
  },
  "app.models.reorderUp": {
    defaultKeys: "alt+up",
    description: "Move model up in order",
  },
  "app.models.reorderDown": {
    defaultKeys: "alt+down",
    description: "Move model down in order",
  },
  "app.tree.filter.default": {
    defaultKeys: "ctrl+d",
    description: "Tree filter: default view",
  },
  "app.tree.filter.userOnly": {
    defaultKeys: "ctrl+u",
    description: "Tree filter: user messages only",
  },
  "app.tree.filter.all": {
    defaultKeys: "ctrl+a",
    description: "Tree filter: show all entries",
  },
  "app.tree.filter.cycleForward": {
    defaultKeys: "ctrl+o",
    description: "Tree filter: cycle forward",
  },
  "app.tree.filter.cycleBackward": {
    defaultKeys: "shift+ctrl+o",
    description: "Tree filter: cycle backward",
  },
  "app.session.togglePath": {
    defaultKeys: "ctrl+p",
    description: "Toggle session path display",
  },
  "app.session.toggleSort": {
    defaultKeys: "ctrl+s",
    description: "Toggle session sort mode",
  },
} as const satisfies KeybindingDefinitions;

export type AppKeybinding = keyof typeof APP_KEYBINDINGS;
export type AppKeybindings = { [K in AppKeybinding]: true };

declare module "#tui" {
  interface Keybindings extends AppKeybindings {}
}

export const KEYBINDINGS = {
  ...TUI_KEYBINDINGS,
  "tui.editor.undo": {
    ...TUI_KEYBINDINGS["tui.editor.undo"],
    defaultKeys: "ctrl+-",
  },
  "tui.altScreen.previousPrompt": {
    ...TUI_KEYBINDINGS["tui.altScreen.previousPrompt"],
    defaultKeys: ["ctrl+shift+up", "ctrl+up"],
  },
  "tui.altScreen.nextPrompt": {
    ...TUI_KEYBINDINGS["tui.altScreen.nextPrompt"],
    defaultKeys: ["ctrl+shift+down", "ctrl+down"],
  },
  "tui.altScreen.search": {
    ...TUI_KEYBINDINGS["tui.altScreen.search"],
    defaultKeys: "ctrl+shift+f",
  },
  ...APP_KEYBINDINGS,
} as const satisfies KeybindingDefinitions;

function toKeybindingsConfig(value: Record<string, unknown>): KeybindingsConfig {
  const config: KeybindingsConfig = {};
  for (const [key, binding] of Object.entries(value)) {
    if (key === "$schema") continue;
    if (!Object.hasOwn(KEYBINDINGS, key)) continue;
    const result = KeybindingValueSchema.safeParse(binding);
    if (result.success) config[key] = result.data;
  }
  return config;
}

interface RawConfigLoadResult {
  config?: Record<string, unknown>;
  error?: string;
}

function loadRawConfig(path: string): RawConfigLoadResult {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(stripBom(readFileSync(path, "utf-8"))) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { error: "expected a JSON object" };
    }
    return { config: parsed as Record<string, unknown> };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export class KeybindingsManager extends TuiKeybindingsManager {
  private configPath: string | undefined;
  private loadError: string | undefined;

  constructor(userBindings: KeybindingsConfig = {}, configPath?: string, loadError?: string) {
    super(KEYBINDINGS, userBindings);
    this.configPath = configPath;
    this.loadError = loadError;
  }

  static create(directory: string = resolveRuntimeHome()): KeybindingsManager {
    const configPath = join(directory, "keybindings.json");
    const { bindings, error } = KeybindingsManager.loadFromFile(configPath);
    return new KeybindingsManager(bindings, configPath, error);
  }

  reload(): void {
    if (!this.configPath) return;
    const { bindings, error } = KeybindingsManager.loadFromFile(this.configPath);
    this.loadError = error;
    this.setUserBindings(bindings);
  }

  /** Warning for a keybindings file that could not be used, or undefined when it loaded or does not exist. */
  getLoadError(): string | undefined {
    return this.loadError;
  }

  private static loadFromFile(path: string): { bindings: KeybindingsConfig; error?: string } {
    const { config, error } = loadRawConfig(path);
    if (error) return { bindings: {}, error: `Invalid keybindings file ${path}: ${error}` };
    if (!config) return { bindings: {} };
    return { bindings: toKeybindingsConfig(config) };
  }
}
