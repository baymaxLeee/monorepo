import type { LocalPendingInput, LocalInteractionResponseCommand } from "@repo/runtime-local/bridge";

import { draftParts } from "../cli/file-processor.ts";
import type { AgentSession } from "../core/agent-session.ts";
import type { Provider } from "../core/model-registry.ts";
import type { Cycle, Setting } from "../core/settings.ts";
import type { InteractiveMode } from "./interactive/interactive-mode.ts";
import { cycleSetting, settings } from "./interactive/settings.ts";

export type Action =
  | { type: "cycle"; action: Cycle }
  | Setting
  | { type: "respond"; command: LocalInteractionResponseCommand }
  | { type: "input"; line: string; target: string | null; mode?: LocalPendingInput["mode"] };

export async function handleCommand(
  action: Action,
  session: AgentSession,
  ui: InteractiveMode | undefined,
  load: () => Promise<Provider[]>,
  enqueue: (action: Action) => void,
) {
  const { output } = session;
  switch (action.type) {
    case "respond":
      return session.respond(action.command);
    case "cycle":
      if (!ui || !output.snapshot) return;
      return session.configure({ type: "model", ...(await cycleSetting(action.action, output.snapshot, load, ui)) });
    case "model":
    case "policy":
      return session.configure(action);
  }
  const { target } = action;
  let text = action.line.trim();
  if (!text || ui?.command(text)) return;
  if (ui && text === "/scoped-models") return ui.showModelsSelector(await load());
  if (text === "/stop") {
    if (!target) throw new Error("没有可停止的轮次");
    return session.stop(target);
  }
  if (text === "/respond") return output.present(true);
  if (text.startsWith("/choose ") || text.startsWith("/answer ")) return session.respond(output.response(text));
  if (/^\/(?:model|thinking|permissions)(?:\s|$)/.test(text))
    return settings(text, output.snapshot!, ui, load, enqueue);
  if (text === "/steer" || text.startsWith("/steer ")) {
    if (!target) throw new Error("当前没有可追加指令的轮次");
    text = text.slice(6).trim();
    if (!text && ui)
      return ui.ask("输入追加指令", (line) => enqueue({ type: "input", line: "/steer " + line, target }));
    if (!text) throw new Error("请输入追加指令");
  } else if (text.startsWith("/")) throw new Error("未知命令，输入 / 查看可用命令");
  return session.send(draftParts(text, output.snapshot?.workspace), target, action.mode);
}
