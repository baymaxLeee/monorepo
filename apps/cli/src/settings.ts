import type { LocalAuthorizationMode, LocalReasoningEffort, LocalSessionState } from "@repo/local-agent-runtime/bridge";
import { z } from "zod";

import type { Terminal } from "./terminal";

const providerSchema = z.object({
  id: z.string().min(1),
  model: z.string(),
  provider_kind: z.string(),
  is_enabled: z.boolean(),
  is_default: z.boolean(),
});
export async function providers(origin: string, token: string) {
  const response = await fetch(origin + "/api/ai-gateway-server/providers", {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: "Bearer " + token },
  });
  if (!response.ok) throw new Error("无法加载当前工作区的模型");
  const items = z
    .array(providerSchema)
    .parse(await response.json())
    .filter((item) => item.provider_kind === "chat" && item.is_enabled);
  if (!items.length) throw new Error("当前工作区没有已启用的对话模型");
  return items;
}
type Provider = z.infer<typeof providerSchema>;

export function selectModel(
  ui: Terminal,
  items: Provider[],
  current: string | undefined,
  choose: (id: string) => void,
  cancel?: () => void,
) {
  const selected = items.findIndex((item) => (current ? item.id === current : item.is_default));
  ui.select({
    title: "选择模型",
    items: items.map((item) => ({ label: item.model, detail: item.id + (item.is_default ? " · 默认" : "") })),
    selected: Math.max(0, selected),
    choose: (index) => choose(items[index]!.id),
    cancel,
  });
}
const efforts = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly LocalReasoningEffort[];
const policies = [
  { id: "ask-for-approval", label: "请求批准", detail: "需要授权的操作由你决定" },
  { id: "risk-based-approval", label: "帮我批准", detail: "自动审核常规操作，必要时仍会询问你" },
  { id: "full-access", label: "完全访问", detail: "允许访问项目以外的文件和运行命令" },
] as const satisfies readonly { id: LocalAuthorizationMode; label: string; detail: string }[];

export type Setting =
  | { type: "policy"; authorizationMode: LocalAuthorizationMode }
  | { type: "model"; providerId: string; reasoningEffort: LocalReasoningEffort };

export async function settings(
  line: string,
  state: LocalSessionState,
  ui: Terminal | undefined,
  load: () => Promise<Provider[]>,
  apply: (change: Setting) => void,
) {
  const [name, value, extra] = line.split(/\s+/);
  if (extra) throw new Error("请指定单个选项");
  if (name === "/model") {
    const items = await load();
    const select = (providerId: string) => apply({ type: "model", providerId, reasoningEffort: state.reasoningEffort });
    if (value && items.some((item) => item.id === value)) select(value);
    else if (ui && !value) selectModel(ui, items, state.providerId, select);
    else throw new Error("可用模型 " + items.map((item) => item.id).join(" · "));
  } else if (name === "/effort") {
    const select = (reasoningEffort: LocalReasoningEffort) =>
      apply({ type: "model", providerId: state.providerId, reasoningEffort });
    const effort = efforts.find((item) => item === value);
    if (effort) select(effort);
    else if (ui && !value)
      ui.select({
        title: "推理强度",
        items: efforts.map((label) => ({ label })),
        selected: efforts.indexOf(state.reasoningEffort),
        choose: (index) => select(efforts[index]!),
      });
    else throw new Error("可用推理强度 " + efforts.join(" · "));
  } else {
    const select = (authorizationMode: LocalAuthorizationMode) => {
      const confirm = () => apply({ type: "policy", authorizationMode });
      if (authorizationMode !== "full-access") confirm();
      else if (ui) {
        ui.write("\n完全访问允许以你的本机身份执行命令，读取、修改和删除项目以外的文件。\n");
        ui.select({
          title: "允许完全访问这台电脑？",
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

export function menu(ui: Terminal, submit: (command: string) => void) {
  const actions = [
    { label: "/model", detail: "选择模型" },
    { label: "/effort", detail: "推理强度" },
    { label: "/permissions", detail: "审批模式" },
    { label: "/respond", detail: "查看待处理的提问和审批" },
    { label: "/steer", detail: "追加当前任务指令" },
    { label: "/stop", detail: "停止当前轮次" },
    { label: "/exit", detail: "离开会话" },
  ];
  ui.select({ title: "会话操作", items: actions, selected: 0, choose: (index) => submit(actions[index]!.label) });
}
