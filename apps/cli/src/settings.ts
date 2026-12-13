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
export async function providers(origin: string, token: string, signal: AbortSignal) {
  const response = await fetch(origin + "/api/ai-gateway-server/providers", {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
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
  search = "",
) {
  const selected = items.findIndex((item) => (current ? item.id === current : item.is_default));
  ui.models = new Map(items.map((item) => [item.id, item.model]));
  ui.select({
    title: "选择模型",
    search,
    items: items.map((item) => ({
      label: (current === item.id ? "✓ " : "") + (item.model || item.id) + (item.is_default ? " · 默认" : ""),
      detail: item.id,
    })),
    selected: Math.max(0, selected),
    choose: (index) => choose(items[index]!.id),
    cancel,
  });
}
const effortLabels = {
  none: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中等",
  high: "高",
  xhigh: "很高",
  max: "最高",
} satisfies Record<LocalReasoningEffort, string>;
const efforts = Object.keys(effortLabels) as LocalReasoningEffort[];
const policies = [
  { id: "ask-for-approval", label: "请求批准", detail: "需要授权的操作由你决定" },
  { id: "risk-based-approval", label: "帮我批准", detail: "自动审核常规操作，必要时仍会询问你" },
  { id: "full-access", label: "完全访问", detail: "允许访问项目以外的文件和运行命令" },
] as const satisfies readonly { id: LocalAuthorizationMode; label: string; detail: string }[];

const states = {
  idle: "就绪",
  running: "运行中",
  waiting: "等待处理",
  interrupted: "已中断",
  cancelled: "已停止",
  error: "执行失败",
} satisfies Record<LocalSessionState["status"], string>;

export function statusLabels(state: LocalSessionState) {
  const policy = policies.find(({ id }) => id === state.authorizationMode)!;
  return {
    state: states[state.status],
    effort: effortLabels[state.reasoningEffort],
    policy: policy.label,
  };
}

export type Setting =
  | { type: "policy"; authorizationMode: LocalAuthorizationMode }
  | { type: "model"; providerId: string; reasoningEffort: LocalReasoningEffort };

export type Cycle = "next" | "previous" | "effort";
export async function cycleSetting(
  action: Cycle,
  state: LocalSessionState,
  load: () => Promise<Provider[]>,
  ui: Terminal,
) {
  const { providerId, reasoningEffort } = state;
  if (action === "effort")
    return { providerId, reasoningEffort: efforts[(efforts.indexOf(reasoningEffort) + 1) % efforts.length]! };
  const items = await load();
  ui.models = new Map(items.map((item) => [item.id, item.model]));
  const position = items.findIndex((item) => item.id === providerId);
  const index = position < 0 ? 0 : (position + (action === "next" ? 1 : -1) + items.length) % items.length;
  return { providerId: items[index]!.id, reasoningEffort };
}

export async function settings(
  line: string,
  state: LocalSessionState,
  ui: Terminal | undefined,
  load: () => Promise<Provider[]>,
  apply: (change: Setting) => void,
) {
  const [name, value, extra] = line.split(/\s+/);
  if (extra && !(ui && name === "/model")) throw new Error("请指定单个选项");
  if (name === "/model") {
    const items = await load();
    const select = (providerId: string) => apply({ type: "model", providerId, reasoningEffort: state.reasoningEffort });
    if (!extra && value && items.some((item) => item.id === value)) select(value);
    else if (ui) selectModel(ui, items, state.providerId, select, undefined, line.slice(6).trim());
    else throw new Error("可用模型 " + items.map((item) => item.id).join(" · "));
  } else if (name === "/effort") {
    const select = (reasoningEffort: LocalReasoningEffort) =>
      apply({ type: "model", providerId: state.providerId, reasoningEffort });
    const effort = efforts.find((item) => item === value);
    if (effort) select(effort);
    else if (ui && !value)
      ui.select({
        title: "推理强度",
        items: efforts.map((id) => ({ label: effortLabels[id], detail: id })),
        selected: efforts.indexOf(state.reasoningEffort),
        choose: (index) => select(efforts[index]!),
      });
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

export const commands = [
  { name: "model", description: "切换对话模型", short: "模型" },
  { name: "effort", description: "调整推理强度", short: "推理" },
  { name: "permissions", description: "更改审批模式", short: "权限" },
  { name: "respond", description: "处理提问和审批", short: "回应" },
  { name: "steer", description: "追加指令", short: "补充" },
  { name: "stop", description: "停止当前任务", short: "停止" },
  { name: "copy", description: "复制最近回复", short: "复制" },
  { name: "context", description: "查看上下文用量", short: "用量" },
  { name: "hotkeys", description: "查看快捷键", short: "快捷键" },
  { name: "resume", description: "搜索并切换会话", short: "恢复" },
  { name: "fullscreen", description: "切换全屏模式", short: "全屏" },
  { name: "exit", description: "离开会话", short: "退出" },
];
