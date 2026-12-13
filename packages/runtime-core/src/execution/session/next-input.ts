import { activeTurn, canStartTurn, queue } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

/** Respect delivery order. Child mail cannot open a Turn in its parent. */
export function nextTurnDelivery(view: Readonly<SessionView>) {
  if (view.session.status !== "open" || activeTurn(view)) return undefined;
  return queue(view).find(canStartTurn);
}
