import { fact, transition } from "../../harness/session-machine/commit.js";
import { admitAndReceive, turnIdForDelivery } from "../../harness/session-machine/transitions.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { Principal, ImportedMessage } from "../../protocol/session-events/index.js";
import type { RuntimeSession } from "./session.js";

/** Install a fork in one commit so recovery can never execute the history import as a model Turn. */
export function importSessionFork(
  session: RuntimeSession,
  history: readonly ImportedMessage[],
  principal: Principal,
  at = new Date().toISOString(),
) {
  const deliveryId = `fork-delivery:${session.sessionId}`;
  const turnId = turnIdForDelivery(session.sessionId, deliveryId);
  return session.transition({ at, commitId: `${turnId}:imported` }, (view) => {
    const previous = view.deliveries[deliveryId];
    if (previous) {
      if (
        previous.turnId !== turnId ||
        previous.outcome !== "handled" ||
        canonicalDigest([previous.history ?? [], previous.principal]) !== canonicalDigest([history, principal])
      ) {
        throw new Error("Fork identity was reused for different history");
      }
      return { replayOf: turnId };
    }
    if (view.session.status !== "new") throw new Error("A fork requires a fresh destination Session");
    const admission = admitAndReceive(view, {
      turnId,
      delivery: { deliveryId, history, parts: [], principal, source: { channel: "fork" } },
    });
    if ("replayOf" in admission) throw new Error("Fork destination Turn already exists");
    return transition([
      ...admission.events,
      fact("delivery.settled", { deliveryId, turnId, outcome: "handled" }),
      fact("turn.settled", { turnId, outcome: "completed" }),
    ]);
  });
}
