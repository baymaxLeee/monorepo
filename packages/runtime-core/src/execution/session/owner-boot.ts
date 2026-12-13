import {
  admitAndReceive,
  receive,
  turnIdForDelivery,
  type NewTurnDelivery,
} from "../../harness/session-machine/transitions.js";
import type { RuntimeTurnAttemptRecord } from "../../hosts/fenced/storage.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { activeTurn } from "../../protocol/session-projection/selectors.js";
import { nextTurnDelivery } from "./next-input.js";
import type { StoredRuntimeSession } from "./session.js";

export type PhysicalOwner = Pick<RuntimeTurnAttemptRecord, "settingsRevision" | "recoverySnapshot">;

export interface TurnSubmission {
  readonly deliveryId: string;
  readonly expectedRevision: number;
  readonly operation: "submit-message" | "edit-message" | "regenerate-message";
  readonly principal: NonNullable<NewTurnDelivery["principal"]>;
  readonly source: NewTurnDelivery["source"];
  readonly messageId?: string;
  readonly parts?: NewTurnDelivery["parts"];
}

export class TurnAdmissionError extends Error {
  constructor(
    readonly code: "request_id_conflict" | "history_revision_conflict" | "active_run_exists" | "target_not_found",
    message: string,
    readonly currentRevision: number,
  ) {
    super(message);
  }
}

function initialAttempt(
  physical: PhysicalOwner,
  turnId: string,
  historyRevision: number,
  operation: "delivery" | "regenerate",
): RuntimeTurnAttemptRecord {
  return {
    ...physical,
    turnId,
    startedAt: new Date().toISOString(),
    attemptEpoch: 1,
    historyRevision,
    operation,
    status: "running",
  };
}

/** One transaction creates the Delivery, its branch of history and its sole
 * executable owner. A replay carries a logical identity only, never a lease. */
export async function admitTurnOwner(
  session: StoredRuntimeSession,
  input: TurnSubmission,
  physical: Required<PhysicalOwner>,
) {
  const { deliveryId, operation, messageId, principal, source, expectedRevision } = input;
  const turnId = turnIdForDelivery(session.sessionId, deliveryId);
  const regenerate = operation === "regenerate-message";
  const attempt = initialAttempt(physical, turnId, expectedRevision, regenerate ? "regenerate" : "delivery");
  const { activeSkillName, clientCapabilities } = physical.recoverySnapshot.execution;
  const requestDigest = canonicalDigest({
    operation,
    messageId: messageId ?? null,
    parts: input.parts ?? [],
    principal,
    source,
    activeSkillName,
    clientCapabilities: clientCapabilities ?? null,
  });

  const claim = await session.startTurnAttempt(
    { at: attempt.startedAt, commitId: `${turnId}:admitted` },
    attempt,
    (view) => {
      // This decision is re-evaluated against the winning prefix on every CAS.
      const delivery = view.deliveries[deliveryId];
      const existing = view.turns[turnId];
      if (delivery || existing) {
        if (
          delivery?.requestDigest !== requestDigest ||
          delivery.turnId !== turnId ||
          !existing ||
          !("deliveryId" in existing.cause) ||
          existing.cause.deliveryId !== deliveryId
        ) {
          throw new TurnAdmissionError(
            "request_id_conflict",
            "request id was reused with different input",
            view.position,
          );
        }
        return { replayOf: turnId };
      }
      if (view.position !== expectedRevision) {
        throw new TurnAdmissionError("history_revision_conflict", "session history revision is stale", view.position);
      }
      if (activeTurn(view) || nextTurnDelivery(view)) {
        throw new TurnAdmissionError(
          "active_run_exists",
          "this session already has an active or queued run",
          view.position,
        );
      }
      const submitted = { deliveryId, principal, source, requestDigest, parts: input.parts ?? [] };
      if (operation === "submit-message") {
        return admitAndReceive(view, { turnId, delivery: submitted });
      }

      const targetId = messageId && (regenerate ? messageId : view.deliveries[messageId]?.turnId);
      const target = targetId ? view.turns[targetId] : undefined;
      const original = target && "deliveryId" in target.cause ? view.deliveries[target.cause.deliveryId] : undefined;
      if (
        target?.status !== "settled" ||
        !original?.parts ||
        original.principal?.type !== "user" ||
        (!regenerate && original.deliveryId !== messageId)
      ) {
        throw new TurnAdmissionError("target_not_found", "target message does not identify a user Turn", view.position);
      }
      return admitAndReceive(view, {
        turnId,
        follows: target.follows,
        delivery: regenerate
          ? { ...submitted, parts: original.parts, source: { control: `regenerate:${target.turnId}` } }
          : submitted,
      });
    },
  );
  return claim.type === "committed"
    ? { acquired: true as const, attempt, projection: claim.projection }
    : { acquired: false as const, turnId };
}

/** Claim the queued Delivery and physical Turn attempt in one transaction.
 * Only the transaction winner can launch an execution transport. */
export async function bootQueuedOwner(
  session: StoredRuntimeSession,
  physical: PhysicalOwner,
  delivery: NonNullable<ReturnType<typeof nextTurnDelivery>>,
  historyRevision: number,
) {
  const turnId = turnIdForDelivery(session.sessionId, delivery.deliveryId);
  const attempt = initialAttempt(physical, turnId, historyRevision, "delivery");
  const claim = await session.startTurnAttempt(
    { at: attempt.startedAt, commitId: `${turnId}:queued` },
    attempt,
    (view) => {
      const current = nextTurnDelivery(view);
      if (current?.deliveryId !== delivery.deliveryId) return { replayOf: delivery.deliveryId };
      return receive(view, {
        turnId,
        deliveries: [
          {
            deliveryId: current.deliveryId,
            history: current.history,
            parts: current.parts ?? [],
          },
        ],
      });
    },
  );
  return claim.type === "committed"
    ? { attempt: { ...attempt, historyRevision: claim.projection.position - 1 }, projection: claim.projection }
    : null;
}
