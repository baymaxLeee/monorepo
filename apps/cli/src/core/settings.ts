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
  { id: "ask-for-approval", label: "Request approval", detail: "Ask me before taking actions that require approval" },
  {
    id: "risk-based-approval",
    label: "Auto-review",
    detail: "Review routine actions automatically and ask me when needed",
  },
  { id: "full-access", label: "Full access", detail: "Allow file access and commands outside the workspace" },
] as const satisfies readonly { id: LocalAuthorizationMode; label: string; detail: string }[];

const states = {
  idle: "",
  running: "",
  waiting: "Needs input",
  interrupted: "Interrupted",
  cancelled: "Cancelled",
  error: "Failed",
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
