import type { DesktopEvent } from "@repo/runtime/desktop";

export function localSessionState(
  sessionSnapshot: Extract<DesktopEvent, { type: "session-updated" }>["sessionSnapshot"],
) {
  return {
    title: sessionSnapshot.title,
    status: sessionSnapshot.status,
    turnId: sessionSnapshot.turnId,
    error: sessionSnapshot.error,
    pendingInputs: sessionSnapshot.pendingInputs,
    providerId: sessionSnapshot.providerId,
    reasoningEffort: sessionSnapshot.reasoningEffort,
    contextUsage: sessionSnapshot.contextUsage,
    authorizationMode: sessionSnapshot.authorizationMode,
  };
}
