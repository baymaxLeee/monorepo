import type { RuntimeTurnAttemptRecord } from "../../execution/journal.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { activeTurn, queue } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { StoredRuntimeSession } from "../journal-session.js";
import { receive } from "../machine/transitions.js";

type PhysicalOwner = Pick<RuntimeTurnAttemptRecord, "ownerToken" | "settingsRevision" | "workspaceGeneration">;

function nextDelivery(view: SessionView) {
  if (view.session.status !== "open" || activeTurn(view)) return undefined;
  return queue(view)[0];
}

/** Eve's owner boot, backed by the host journal's atomic Turn/attempt claim.
 * Only the transaction winner can launch an execution transport. */
export async function bootQueuedOwner(
  session: StoredRuntimeSession,
  prepareOwner: () => PhysicalOwner | Promise<PhysicalOwner>,
) {
  const loaded = await session.load();
  const delivery = nextDelivery(loaded.view);
  if (!delivery) return null;
  const turnId = canonicalDigest({ sessionId: session.sessionId, deliveryId: delivery.deliveryId });
  const physical = await prepareOwner();
  const startedAt = new Date().toISOString();
  const attempt: RuntimeTurnAttemptRecord = {
    ...physical,
    turnId,
    startedAt,
    attemptEpoch: 1,
    historyRevision: loaded.position,
    nextSettingsRevision: physical.settingsRevision,
    operation: "delivery",
    status: "running",
  };
  const claim = await session.startTurnAttempt({ at: startedAt, commitId: `${turnId}:queued` }, attempt, (view) => {
    const current = nextDelivery(view);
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
  });
  return claim.type === "committed" ? { attempt, projection: claim.projection } : null;
}
