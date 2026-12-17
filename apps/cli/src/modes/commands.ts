import type { LocalPendingInput, LocalInteractionResponseCommand } from "@repo/runtime-local/bridge";

import { draftParts, type ImageDraft } from "../cli/file-processor.ts";
import type { AgentSession } from "../core/agent-session.ts";
import type { LoadModels } from "../core/model-registry.ts";
import type { Cycle, Setting } from "../core/settings.ts";
import type { InteractiveMode } from "./interactive/interactive-mode.ts";
import { cycleSetting, settings } from "./interactive/settings.ts";

export type Action =
  | { type: "cycle"; action: Cycle }
  | Setting
  | { type: "respond"; command: LocalInteractionResponseCommand }
  | { type: "input"; line: string; draft?: ImageDraft; target: string | null; mode?: LocalPendingInput["mode"] };

export async function handleCommand(
  action: Action,
  session: AgentSession,
  ui: InteractiveMode | undefined,
  load: LoadModels,
  enqueue: (action: Action) => void,
) {
  const { output } = session;
  switch (action.type) {
    case "respond":
      return session.respond(action.command);
    case "cycle":
      if (!ui || !output.snapshot) return;
      if (action.action !== "effort" && !ui.models.length) {
        return ui.selectors.load(
          "Loading models…",
          async (signal) => {
            const items = await load(signal);
            if (signal.aborted) return;
            ui.models = items;
            ui.dismiss();
            enqueue(action);
          },
          (error) => output.reportError(error instanceof Error ? error.message : "Could not load models."),
        );
      }
      return session.configure({ type: "model", ...cycleSetting(action.action, output.snapshot, ui) });
    case "model":
    case "policy":
      return session.configure(action);
  }
  const { target } = action;
  let text = action.line.trim();
  if (!text || ui?.command(text)) return;
  if (ui && text === "/scoped-models") return ui.showModelsSelector(ui.models, load);
  if (text === "/stop") {
    if (!target) throw new Error("No active turn to stop.");
    return session.stop(target);
  }
  if (text === "/respond") return output.present(true);
  if (text.startsWith("/choose ") || text.startsWith("/answer ")) return session.respond(output.response(text));
  if (/^\/(?:model|thinking|permissions)(?:\s|$)/.test(text))
    return settings(text, output.snapshot!, ui, load, enqueue);
  if (text === "/steer" || text.startsWith("/steer ")) {
    if (!target) throw new Error("No active turn to steer.");
    text = text.slice(6).trim();
    if (!text && ui)
      return ui.ask("Add instructions", (line) => enqueue({ type: "input", line: "/steer " + line, target }));
    if (!text) throw new Error("Enter instructions for the current turn.");
  } else if (text.startsWith("/")) throw new Error("Unknown command. Type / to see available commands.");
  // Image positions belong to the submitted line, including any /steer prefix.
  const offset = action.line.trimEnd().length - text.length;
  const images = action.draft?.images.map(({ start, end, path }) => ({
    start: start - offset,
    end: end - offset,
    path,
  }));
  return session.send(draftParts(text, output.snapshot?.workspace, images), target, action.mode);
}
