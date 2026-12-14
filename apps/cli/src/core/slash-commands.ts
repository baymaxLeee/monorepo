export interface BuiltinSlashCommand {
  name: string;
  description: string;
  argumentHint?: string;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
  { name: "settings", description: "Open settings menu" },
  { name: "model", description: "Select model (opens selector UI)", argumentHint: "<provider>" },
  { name: "tree", description: "Navigate session tree (switch branches)" },
  { name: "thinking", description: "Set thinking level", argumentHint: "<level>" },
  { name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
  { name: "copy", description: "Copy last agent message to clipboard" },
  { name: "session", description: "Show session info and stats" },
  { name: "hotkeys", description: "Show all keyboard shortcuts" },
  { name: "fork", description: "Create a new fork from a previous user message" },
  { name: "clone", description: "Duplicate the current session at the current position" },
  { name: "new", description: "Start a new session" },
  { name: "resume", description: "Resume another session" },
  { name: "reload", description: "Reload keybindings and themes" },
  { name: "quit", description: "Quit Baymax" },
  { name: "permissions", description: "Change approval mode" },
  { name: "respond", description: "Respond to a pending question or approval" },
  { name: "steer", description: "Send instructions to the current turn" },
  { name: "stop", description: "Stop the current turn" },
];
