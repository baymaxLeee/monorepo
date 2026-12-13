/** Inbox boundaries over immutable, ordered Delivery rows. */
import { isAgentMailboxMessage, isTurnFollowUp, queue } from "../protocol/session-projection/selectors.js";
import type { SessionView } from "../protocol/session-projection/tables.js";

export function prepareBoundary(view: SessionView, turnId: string) {
  const inbox = queue(view);
  return {
    steering: inbox.filter(({ source }) => isTurnFollowUp(source, turnId)).map(({ deliveryId }) => deliveryId),
    mailbox: inbox.filter(({ source }) => isAgentMailboxMessage(source)).map(({ deliveryId }) => deliveryId),
  };
}
