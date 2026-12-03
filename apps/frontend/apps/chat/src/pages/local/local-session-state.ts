import type { DesktopEvent } from "@repo/runtime/desktop";

export function localSessionState(thread: Extract<DesktopEvent, { type: "thread" }>["thread"]) {
  return {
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
