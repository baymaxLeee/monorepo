import type { LocalAuthorizationMode, LocalReasoningEffort } from "@repo/runtime-local/bridge";

import type { LoadModels } from "../../core/model-registry.ts";
import type { SessionView } from "../../core/settings.ts";
import { efforts, policies, type Cycle, type Setting } from "../../core/settings.ts";
import type { InteractiveMode } from "./interactive-mode.ts";
import type { ThemeColor } from "./theme/theme.ts";

export const policyColors = {
  "ask-for-approval": "success",
  "risk-based-approval": "warning",
  "full-access": "error",
} as const satisfies Record<LocalAuthorizationMode, ThemeColor>;

export function cycleSetting(action: Cycle, state: SessionView, ui: InteractiveMode) {
  const { providerId, reasoningEffort } = state;
  if (action === "effort")
    return { providerId, reasoningEffort: efforts[(efforts.indexOf(reasoningEffort) + 1) % efforts.length]! };
  const available = ui.models;
  const scoped = ui.getScopedModels(available);
  const items = scoped.length ? scoped : available;
  const position = items.findIndex((item) => item.id === providerId);
  const index = position < 0 ? 0 : (position + (action === "next" ? 1 : -1) + items.length) % items.length;
  return { providerId: items[index]!.id, reasoningEffort };
}

export async function settings(
  line: string,
  state: SessionView,
  ui: InteractiveMode | undefined,
  load: LoadModels,
  apply: (change: Setting) => void,
) {
  const [name, value, extra] = line.split(/\s+/);
  if (extra && !(ui && name === "/model")) throw new Error("Specify one option.");
  if (name === "/model") {
    const items = ui ? ui.models : await load();
    const select = (providerId: string) => apply({ type: "model", providerId, reasoningEffort: state.reasoningEffort });
    if (!extra && value && items.some((item) => item.id === value)) select(value);
    else if (ui && value && !extra && !items.length) {
      ui.selectors.load(
        "Loading models…",
        async (signal) => {
          const fresh = await load(signal);
          if (signal.aborted) return;
          ui.models = fresh;
          ui.dismiss();
          if (fresh.some((item) => item.id === value)) {
            select(value);
            ui.onIdle?.();
          } else ui.selectModel(fresh, state.providerId, select, value);
        },
        (error) => ui.restore(line, error instanceof Error ? error.message : "Could not load models."),
      );
    } else if (ui) ui.selectModel(items, state.providerId, select, line.slice(6).trim(), load);
    else throw new Error("Available models: " + items.map((item) => item.id).join(" · "));
  } else if (name === "/thinking") {
    const select = (reasoningEffort: LocalReasoningEffort) =>
      apply({ type: "model", providerId: state.providerId, reasoningEffort });
    const effort = efforts.find((item) => item === value?.toLowerCase());
    if (effort) select(effort);
    else if (ui && !value) ui.selectThinking(state.reasoningEffort, efforts, select);
    else throw new Error("Reasoning levels: " + efforts.join(" · "));
  } else {
    const select = (authorizationMode: LocalAuthorizationMode) => {
      const confirm = () => apply({ type: "policy", authorizationMode });
      if (authorizationMode !== "full-access") confirm();
      else if (ui) {
        ui.select({
          title: "Allow full access to this computer?",
          prompt: "Comer can run commands as you and read, edit, or delete files outside this workspace.",
          items: [{ label: "Cancel" }, { label: "Enable full access" }],
          selected: 0,
          choose: (index) => {
            if (index === 1) confirm();
          },
        });
      } else throw new Error("Full access requires interactive confirmation.");
    };
    const policy = policies.find((item) => item.id === value);
    if (policy) select(policy.id);
    else if (ui && !value)
      ui.select({
        title: "Approval mode",
        items: policies.map(({ id, label, detail }) => ({ label, detail, labelColor: policyColors[id] })),
        selected: policies.findIndex((item) => item.id === state.authorizationMode),
        choose: (index) => select(policies[index]!.id),
      });
    else throw new Error("Approval modes: " + policies.map((item) => item.id).join(" · "));
  }
}
