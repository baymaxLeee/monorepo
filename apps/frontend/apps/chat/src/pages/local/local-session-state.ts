import type { LocalEvent } from "@repo/shared/desktop";

export function localSessionState(
  sessionSnapshot: Extract<LocalEvent, { type: "session-updated" }>["sessionSnapshot"],
) {
  return {
    title: sessionSnapshot.title,
    status: sessionSnapshot.status,
    turnId: sessionSnapshot.turnId,
    error: sessionSnapshot.error,
    pendingInputs: sessionSnapshot.pendingInputs,
    providerId: sessionSnapshot.providerId,
    model: sessionSnapshot.model,
    reasoningEffort: sessionSnapshot.reasoningEffort,
    contextUsage: sessionSnapshot.contextUsage,
    authorizationMode: sessionSnapshot.authorizationMode,
  };
}
