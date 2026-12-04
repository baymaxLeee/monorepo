import type { RuntimeTurnAttemptOwnership } from "../../execution/journal.js";
import type { ErrorInfo } from "../../protocol/session-events/envelope.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { StoredRuntimeSession } from "../journal-session.js";
import { cancelTurn, failTurn } from "../machine/transitions.js";
import { decideSessionAction } from "../program/decision.js";

export type RecoverySettlement =
  | { readonly status: "cancelled"; readonly reason: string }
  | { readonly status: "failed"; readonly error: ErrorInfo };

export type RecoveryClaim<Token, Boundary> =
  | { readonly state: "stable" }
  | ({ readonly state: "claimed"; readonly token: Token } & Boundary)
  | { readonly state: "interrupted"; readonly token: Token; readonly settlement: RecoverySettlement };

/** Eve's bound for repeated infrastructure interruption of one logical Turn. */
export const MAX_TURN_INTERRUPTIONS = 3;

export function sessionCanProgress(view: SessionView, turnId: string): boolean {
  if (view.turns[turnId]?.status !== "running") return false;
  const action = decideSessionAction(view);
  switch (action.type) {
    case "wait-interaction":
    case "wait-client":
    case "wait-tasks":
    case "wait-execution":
      return false;
    default:
      return true;
  }
}

export const SessionRecovery = {
  classify<B>(input: {
    readonly status: string;
    readonly previousError: unknown;
    readonly boundary: B | null | undefined;
    /** Already-durable interrupted physical attempts for this Turn. */
    readonly interruptedAttempts: number;
    readonly view?: SessionView;
    readonly turnId: string;
  }):
    | { state: "stable" }
    | { state: "resume"; boundary: B }
    | { state: "interrupted"; settlement: RecoverySettlement } {
    const error = input.previousError as Partial<ErrorInfo> | null;
    if (input.status === "cancelling" || error?.code === "RECOVERY_CANCELLED") {
      return { state: "interrupted", settlement: { status: "cancelled", reason: "user-cancelled-during-recovery" } };
    }
    if (input.boundary == null || (input.status === "interrupted" && error?.code === "TURN_OWNERSHIP_LOST")) {
      return {
        state: "interrupted",
        settlement: {
          status: "failed",
          error: {
            code: error?.code ?? "RECOVERY_BOUNDARY_MISSING",
            message: error?.message ?? "Turn has no durable recovery boundary; refusing to replay",
          },
        },
      };
    }
    if (input.status === "waiting" && (!input.view || !sessionCanProgress(input.view, input.turnId))) {
      return { state: "stable" };
    }
    const interruptions = input.interruptedAttempts + (input.status === "interrupted" ? 0 : 1);
    if (interruptions > MAX_TURN_INTERRUPTIONS) {
      return {
        state: "interrupted",
        settlement: {
          status: "failed",
          error: {
            code: "STEP_INTERRUPTED",
            message: "This turn was interrupted too many times to continue.",
          },
        },
      };
    }
    return { state: "resume", boundary: input.boundary };
  },

  settle(session: StoredRuntimeSession, owner: RuntimeTurnAttemptOwnership, settlement: RecoverySettlement) {
    const { turnId, attemptEpoch } = owner;
    return session.transitionAfterTurnAttemptInterruption(
      owner,
      {
        at: new Date().toISOString(),
        commitId: `${turnId}:attempt:${attemptEpoch}:recovery-refused`,
      },
      (view) =>
        view.turns[turnId]?.status === "settled"
          ? { replayOf: turnId }
          : settlement.status === "cancelled"
            ? cancelTurn(view, turnId, settlement.reason)
            : failTurn(view, turnId, settlement.error),
    );
  },
};
