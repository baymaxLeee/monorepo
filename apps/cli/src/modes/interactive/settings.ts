import type { LocalAuthorizationMode, LocalReasoningEffort } from "@repo/runtime-local/bridge";

import type { LoadModels } from "../../core/model-registry.ts";
import type { SessionView } from "../../core/settings.ts";
import { efforts, policies, type Cycle, type Setting } from "../../core/settings.ts";
import type { InteractiveMode } from "./interactive-mode.ts";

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
  if (extra && !(ui && name === "/model")) throw new Error("请指定单个选项");
  if (name === "/model") {
    const items = ui ? ui.models : await load();
    const select = (providerId: string) => apply({ type: "model", providerId, reasoningEffort: state.reasoningEffort });
    if (!extra && value && items.some((item) => item.id === value)) select(value);
    else if (ui && value && !extra && !items.length) {
      ui.selectors.load(
        "正在加载模型…",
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
        (error) => ui.restore(line, error instanceof Error ? error.message : "无法加载模型"),
      );
    } else if (ui) ui.selectModel(items, state.providerId, select, line.slice(6).trim(), load);
    else throw new Error("可用模型 " + items.map((item) => item.id).join(" · "));
  } else if (name === "/thinking") {
    const select = (reasoningEffort: LocalReasoningEffort) =>
      apply({ type: "model", providerId: state.providerId, reasoningEffort });
    const effort = efforts.find((item) => item === value?.toLowerCase());
    if (effort) select(effort);
    else if (ui && !value) ui.selectThinking(state.reasoningEffort, efforts, select);
    else throw new Error("可用推理强度 " + efforts.join(" · "));
  } else {
    const select = (authorizationMode: LocalAuthorizationMode) => {
      const confirm = () => apply({ type: "policy", authorizationMode });
      if (authorizationMode !== "full-access") confirm();
      else if (ui) {
        ui.select({
          title: "允许完全访问这台电脑？",
          prompt: "完全访问允许以你的本机身份执行命令，读取、修改和删除项目以外的文件。",
          items: [{ label: "取消" }, { label: "确认开启完全访问" }],
          selected: 0,
          choose: (index) => {
            if (index === 1) confirm();
          },
        });
      } else throw new Error("开启完全访问需要交互式确认");
    };
    const policy = policies.find((item) => item.id === value);
    if (policy) select(policy.id);
    else if (ui && !value)
      ui.select({
        title: "审批模式",
        items: policies,
        selected: policies.findIndex((item) => item.id === state.authorizationMode),
        choose: (index) => select(policies[index]!.id),
      });
    else throw new Error("可用审批模式 " + policies.map((item) => item.id).join(" · "));
  }
}
