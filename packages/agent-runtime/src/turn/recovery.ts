export type TurnRecoveryDecision =
  | "resume-next-step"
  | "resume-waiting"
  | "regenerate-model"
  | "reconcile-effect"
  | "interrupt";

export const RUNTIME_CONTEXT_PROJECTION_VERSION = "runtime-context-projection-v2";

/** Non-secret facts required to deterministically re-enter one model boundary.
 * Hosts persist this same shape even when their surrounding database dialects
 * and resource lifecycles differ. */
export interface PersistedTurnRecoverySnapshot {
  schemaVersion: 3;
  execution: {
    operation: "submit-message" | "edit-message" | "regenerate-message" | "tool-continuation";
    assistantMessageId: string;
    reasoningEffort: string;
    authorizationMode: string;
    pluginActivations: Array<{ pluginId: string; bindings?: Record<string, string> }>;
    skills: Array<{ id: string; name: string; description: string }>;
    generateTitle: boolean;
    activeSkillName: string | null;
    clientCapabilities?: { uiAgent?: "ui-sdk" };
    instructions: string | null;
    providerBinding: {
      id: string;
      model: string;
      baseUrl: string;
      contextWindow: number;
      maxOutputTokens: number;
      supportsImageInput: boolean;
      providerKind?: string;
    };
  };
}

export interface TurnRecoveryFacts {
  /** A frozen snapshot and journal generation can rebuild the exact attempt boundary. */
  hasRecoveryBoundary: boolean;
  cancellationRequested: boolean;
  waitingForClient: boolean;
  committedStep: boolean;
  toolEffect: "none" | "committed" | "unconfirmed";
}

/** Classify recovery from persisted facts only. This never inspects or serializes
 * a ToolLoopAgent instance, promise, stream or JavaScript instruction position. */
export function classifyTurnRecovery(boundary: TurnRecoveryFacts): TurnRecoveryDecision {
  if (boundary.cancellationRequested) return "interrupt";
  if (boundary.toolEffect === "unconfirmed") return "reconcile-effect";
  if (!boundary.hasRecoveryBoundary) return "interrupt";
  if (boundary.waitingForClient) return "resume-waiting";
  // A committed effect without its SDK step is not enough to reconstruct the
  // model transcript: hosts may intentionally persist only redacted tool input.
  // Cross-attempt replay is safe once the committed step carries the call id.
  if (boundary.committedStep) return "resume-next-step";
  if (boundary.toolEffect === "committed") return "interrupt";
  return "regenerate-model";
}
