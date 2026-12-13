import type { SessionAction } from "../execution/core/kernel-host.js";
import type { ErrorInfo } from "../protocol/session-events/envelope.js";

export type TurnProgramOutcome =
  | { readonly status: "completed" }
  | { readonly status: "waiting" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly error: ErrorInfo };

export type SessionProgramStep =
  | { readonly type: "progressed"; readonly action: SessionAction }
  | { readonly type: "waiting" | "recheck"; readonly action: SessionAction };

/**
 * The journal supplies pending messages, the previous response and tool
 * results at each boundary. A fresh and a resumed owner run the same loop.
 * Owner boot handles follow-ups for the next Turn after this loop ends.
 */
export async function runLoop(
  next: (signal?: AbortSignal) => Promise<SessionProgramStep>,
  signal?: AbortSignal,
): Promise<TurnProgramOutcome> {
  while (true) {
    signal?.throwIfAborted();
    const step = await next(signal);
    if (step.type === "recheck") continue;
    if (step.action.type === "cancel-turn") return { status: "cancelled" };
    if (step.action.type === "fail-turn") return { status: "failed", error: step.action.error };
    if (step.action.type === "complete-turn") return { status: "completed" };
    if (step.type === "waiting") return { status: "waiting" };
  }
}
