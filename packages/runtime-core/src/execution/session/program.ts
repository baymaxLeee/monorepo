import { activeTurn, isParentInput } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { nextTurnDelivery } from "./next-input.js";
import {
  bootQueuedOwner,
  rejectQueuedAssignment,
  TurnPreparationRejectedError,
  type PhysicalOwner,
} from "./owner-boot.js";
import type { StoredRuntimeSession } from "./session.js";

/** Admission hands control to the physical owner. On release the loop
 * reads a fresh journal prefix and opens a separate stream for the next Turn. */
export async function runSessionLoop<T>(
  session: StoredRuntimeSession,
  ports: {
    resume(turnId: string, view: SessionView): Promise<void> | void;
    prepare(view: SessionView): Promise<{ physical: PhysicalOwner; prepared: T }>;
  },
) {
  for (;;) {
    const { view } = await session.load();
    const current = activeTurn(view);
    if (current) {
      await ports.resume(current.turnId, view);
      // A refused recovery may have closed this Turn synchronously.
      if ((await session.load()).view.turns[current.turnId]?.status === "settled") continue;
      return null;
    }
    const delivery = nextTurnDelivery(view);
    if (!delivery) return null;
    let preparation: { physical: PhysicalOwner; prepared: T };
    try {
      preparation = await ports.prepare(view);
    } catch (error) {
      if (!(error instanceof TurnPreparationRejectedError) || !isParentInput(view, delivery)) throw error;
      await rejectQueuedAssignment(session, delivery.deliveryId, view.position, error.reason);
      continue;
    }
    const { physical, prepared } = preparation;
    const started = await bootQueuedOwner(session, physical, delivery, view.position);
    if (started) return { ...started, prepared };
    // The queue head changed before admission. Re-read before deciding
    // whether there is another Turn to serve.
  }
}
