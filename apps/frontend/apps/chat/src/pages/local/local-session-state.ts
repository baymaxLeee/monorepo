import type { LocalThread } from "@repo/runtime/desktop";

export function localSessionState(thread: LocalThread) {
  return {
    historyCursor: thread.historyCursor,
    branches: thread.branches,
    title: thread.title,
    status: thread.status,
    turnId: thread.turnId,
    error: thread.error,
    pendingInputs: thread.pendingInputs,
    providerId: thread.providerId,
    reasoningEffort: thread.reasoningEffort,
    contextUsage: thread.contextUsage,
    interactionBindings: thread.interactionBindings,
    authorizationMode: thread.authorizationMode,
  };
}
