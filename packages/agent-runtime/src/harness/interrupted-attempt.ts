import { driveKernel } from "../execution/core/kernel-host.js";
import type {
  PersistedTurnRecoverySnapshot,
  TurnRecovery,
  TurnRecoveryBoundary,
} from "../execution/session/checkpoint.js";
import type { StoredRuntimeSession } from "../execution/session/session.js";
import type { RuntimeTurnAttemptOwnership } from "../hosts/fenced/storage.js";
import { canonicalDigest } from "../protocol/canonical.js";
import type { ErrorInfo } from "../protocol/session-events/envelope.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { cancelTurn, failTurn } from "./session-machine/transitions.js";

export type RecoverySettlement =
  | { readonly status: "cancelled"; readonly reason: string }
  | { readonly status: "failed"; readonly error: ErrorInfo };

export type RecoveryClaim<Token, Boundary> =
  | { readonly state: "stable" }
  | ({ readonly state: "claimed"; readonly token: Token } & Boundary)
  | { readonly state: "interrupted"; readonly token: Token; readonly settlement: RecoverySettlement };

/** Limit on repeated infrastructure interruption of one logical Turn. */
export const MAX_TURN_INTERRUPTIONS = 3;

export function sessionCanProgress(view: SessionView, turnId: string): boolean {
  if (view.turns[turnId]?.status !== "running") return false;
  const action = driveKernel(view);
  switch (action.type) {
    case "wait-interaction":
    case "wait-tasks":
      return false;
    default:
      return true;
  }
}

export const SessionRecovery = {
  validateCapabilities(
    snapshot: PersistedTurnRecoverySnapshot,
    current: Pick<PersistedTurnRecoverySnapshot["execution"], "contextSourceDigest" | "providerBinding">,
  ) {
    if (current.contextSourceDigest !== snapshot.execution.contextSourceDigest)
      throw new Error("Turn recovery context capabilities changed after admission");
    if (canonicalDigest(current.providerBinding) !== canonicalDigest(snapshot.execution.providerBinding))
      throw new Error("Turn recovery provider binding changed after admission");
  },

  classify<Counter extends number | bigint>(input: {
    readonly status: string;
    readonly previousError: unknown;
    readonly boundary: TurnRecoveryBoundary<Counter> | null | undefined;
    readonly sessionId: string;
    readonly attemptEpoch: Counter;
    readonly settingsRevision: Counter;
    readonly historyRevision: number;
    readonly admission: PersistedTurnRecoverySnapshot | null | undefined;
    /** Already-durable interrupted physical attempts for this Turn. */
    readonly interruptedAttempts: number;
    readonly view?: SessionView;
    readonly turnId: string;
  }):
    | { state: "stable" }
    | { state: "resume"; boundary: TurnRecovery<Counter> }
    | { state: "interrupted"; settlement: RecoverySettlement } {
    const error = input.previousError as Partial<ErrorInfo> | null;
    if (input.status === "cancelling" || error?.code === "RECOVERY_CANCELLED") {
      return { state: "interrupted", settlement: { status: "cancelled", reason: "user-cancelled-during-recovery" } };
    }
    const { sessionId, turnId, attemptEpoch, settingsRevision, historyRevision, admission } = input;
    const boundary =
      input.boundary ??
      (admission && {
        sessionId,
        turnId,
        attemptEpoch,
        settingsRevision,
        historyRevision,
        modelRunId: null,
        snapshot: admission,
        provisional: true as const,
      });
    if (!boundary) {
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
    if (
      boundary.sessionId !== sessionId ||
      boundary.turnId !== turnId ||
      boundary.attemptEpoch > attemptEpoch ||
      boundary.historyRevision > historyRevision
    ) {
      return {
        state: "interrupted",
        settlement: {
          status: "failed",
          error: {
            code: "RECOVERY_BOUNDARY_MISMATCH",
            message: "Recovery boundary does not belong to this Turn prefix",
          },
        },
      };
    }
    if (input.status === "waiting" && (!input.view || !sessionCanProgress(input.view, input.turnId))) {
      return { state: "stable" };
    }
    const interruptions =
      input.interruptedAttempts + (input.status === "interrupted" || input.status === "waiting" ? 0 : 1);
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
    return { state: "resume", boundary };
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
