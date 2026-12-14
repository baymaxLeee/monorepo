import type { LocalAuthorizationMode, LocalReasoningEffort, LocalSessionState } from "@repo/runtime-local/bridge";

export const effortLabels: Record<LocalReasoningEffort, string> = {
  none: "No reasoning",
  minimal: "Very brief reasoning",
  low: "Light reasoning",
  medium: "Moderate reasoning",
  high: "Deep reasoning",
  xhigh: "Extra-high reasoning",
  max: "Maximum reasoning",
};
export const efforts = Object.keys(effortLabels) as LocalReasoningEffort[];
export const policies = [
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

export type SessionView = Omit<LocalSessionState, "id" | "updatedAt"> & { id?: string; updatedAt?: string };

export function statusLabels(state: SessionView) {
  const policy = policies.find(({ id }) => id === state.authorizationMode)!;
  return {
    state: states[state.status],
    policy: policy.label,
  };
}

export type Setting =
  | { type: "policy"; authorizationMode: LocalAuthorizationMode }
  | { type: "model"; providerId: string; reasoningEffort: LocalReasoningEffort };

export type Cycle = "next" | "previous" | "effort";
