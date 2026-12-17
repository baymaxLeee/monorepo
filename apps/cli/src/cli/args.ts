import { realpath } from "node:fs/promises";
import { parseArgs } from "node:util";

import { configuredPlatform, defaultPlatform } from "@repo/runtime-local/platform-url";
import { z } from "zod";

import { BUILTIN_SLASH_COMMANDS } from "../core/slash-commands.ts";

export const help = [
  "Comer",
  "",
  "comer [chat] [--workspace DIR] [--provider ID] [--tui-mode fullscreen|regular]",
  "comer login | logout",
  "comer list",
  "comer resume [SESSION] [--tui-mode fullscreen|regular]",
  'comer exec [--session SESSION | --provider ID [--workspace DIR]] "message"',
  "comer stop SESSION --turn TURN",
  "",
  "Sign in through your browser. Comer shares credentials with the desktop app.",
  "Run comer login before using scripts. Use --json for JSON Lines output.",
  "Your first message grants read and write access to the current directory.",
  "Use --workspace DIR to choose another directory. Resuming keeps the original workspace.",
  "Model requests go to the platform. New sessions start in Request approval mode.",
  "",
  "Interactive sessions start with the default chat model and medium reasoning.",
  "Type / to browse commands, Tab to complete, and Enter to select.",
  BUILTIN_SLASH_COMMANDS.map(({ name }) => "/" + name).join("  "),
  "",
  "Fullscreen is the default. Use /settings to switch to native terminal scrolling.",
  "Click Steps to toggle one turn or press Ctrl+O to toggle all turns.",
  "Paste an image with Ctrl+V, drop files, or type @./path. Ctrl+J inserts a newline.",
  "While working, Enter adds instructions and Alt+Enter queues the next turn.",
  "With an empty draft, Ctrl+C offers to cancel, run in the background, or cancel and exit.",
  "When idle, press Ctrl+C twice to exit.",
  "In a pipe, use /choose INTERACTION_ID OPTION_ID or /answer INTERACTION_ID TEXT.",
].join("\n");

export async function parseCliArgs(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      workspace: { type: "string" },
      provider: { type: "string" },
      session: { type: "string" },
      turn: { type: "string" },
      "tui-mode": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  if (process.platform !== "darwin") throw new Error("Local execution requires macOS.");
  const [command = "chat", ...args] = positionals;
  const interactive = command === "resume" || command === "chat";
  const terminal = !!process.stdin.isTTY;
  const useTui = interactive && !values.json && terminal && !!process.stdout.isTTY;

  const creating = command === "chat" || (command === "exec" && values.session === undefined);
  const pickSession = command === "resume" && useTui && args.length === 0;
  const id = command === "resume" || command === "stop" ? args[0] : values.session;
  if (
    (values["tui-mode"] !== undefined &&
      (!useTui || (values["tui-mode"] !== "fullscreen" && values["tui-mode"] !== "regular"))) ||
    !["login", "logout", "chat", "list", "resume", "exec", "stop"].includes(command) ||
    (command === "exec"
      ? !args.join(" ").trim()
      : !pickSession && args.length !== (command === "resume" || command === "stop" ? 1 : 0)) ||
    (values.session !== undefined && command !== "exec") ||
    (id !== undefined && !z.uuid().safeParse(id).success) ||
    (command === "stop" ? !values.turn : values.turn !== undefined) ||
    (creating
      ? values.workspace === "" || (!values.provider && !useTui)
      : values.workspace !== undefined || values.provider !== undefined)
  )
    throw new Error(help);
  const url = configuredPlatform();
  const origin = url.origin;
  if (url.protocol === "http:" && origin === defaultPlatform)
    process.stderr.write("Warning: " + origin + " uses unencrypted HTTP. Use a test account only.\n");
  const workspace = creating ? await realpath(values.workspace ?? process.cwd()) : null;

  return {
    values,
    tuiMode: values["tui-mode"] === "regular" ? ("regular" as const) : ("fullscreen" as const),
    command,
    args,
    interactive,
    terminal,
    useTui,
    pickSession,
    id,
    origin,
    workspace,
  };
}
