import { fact, transition } from "../../harness/session-machine/commit.js";
import { cancelTurn, completeTurn, failTurn } from "../../harness/session-machine/transitions.js";
import type { RuntimeTurnAttemptOwnership } from "../../hosts/fenced/storage.js";
import type { ErrorInfo } from "../../protocol/session-events/envelope.js";
import { activeTurn } from "../../protocol/session-projection/selectors.js";
import type { StoredRuntimeSession } from "./session.js";

export type TurnSettlement =
  | { readonly status: "completed"; readonly position: number; readonly reply: readonly string[] }
  | { readonly status: "failed"; readonly error: ErrorInfo }
  | { readonly status: "cancelled"; readonly reason: string };

/** The terminal line and release of its physical writer share one transaction. */
export function settleOwnedTurn(
  session: StoredRuntimeSession,
  owner: RuntimeTurnAttemptOwnership,
  result: TurnSettlement,
) {
  const { turnId, attemptEpoch } = owner;
  const at = new Date().toISOString();
  return session.settleTurnAttempt(
    { at, commitId: `${turnId}:attempt:${attemptEpoch}:${result.status}` },
    { ...owner, status: result.status, endedAt: at, error: result.status === "failed" ? result.error : undefined },
    (view) => {
      if (view.turns[turnId]?.status === "settled") return { replayOf: turnId };
      switch (result.status) {
        case "failed":
          return failTurn(view, turnId, result.error);
        case "cancelled":
          return cancelTurn(view, turnId, result.reason);
        case "completed":
          if (view.position !== result.position) return { replayOf: turnId };
          return completeTurn(view, turnId, result.reply);
      }
    },
  );
}

export interface SessionCleanupHost {
  findChild(id: string): Promise<StoredRuntimeSession | null>;
  cancelTurn(id: string, turnId: string): Promise<void>;
}

export async function finalizeSessionTree(
  child: StoredRuntimeSession,
  host: SessionCleanupHost,
  reason: string,
): Promise<string[]> {
  // Cancel queued deliveries first so releasing the interrupted Turn cannot
  // start a replacement. Close the Session once its physical writer drains.
  for (;;) {
    const { view } = await child.load();
    if (view.session.status === "ended") break;
    const turn = activeTurn(view);
    if (turn) {
      await child.transition(
        { at: new Date().toISOString(), commitId: `${turn.turnId}:discard-child-inbox:${view.position}` },
        (current) => {
          const queued = Object.values(current.deliveries).filter((row) => row.status === "admitted");
          return queued.length
            ? transition(
                queued.map((row) =>
                  fact("delivery.settled", { deliveryId: row.deliveryId, outcome: "ignored", reason }),
                ),
              )
            : { replayOf: turn.turnId };
        },
      );
      await host.cancelTurn(child.sessionId, turn.turnId);
      if ((await child.load()).view.turns[turn.turnId]?.status !== "settled")
        throw new Error("Child cancellation is still pending");
      continue;
    }
    const closed = await child.transition(
      { at: new Date().toISOString(), commitId: `${child.sessionId}:ended` },
      (current) => {
        if (current.session.status === "ended" || activeTurn(current)) return { replayOf: child.sessionId };
        return transition([
          ...(current.session.status === "new" ? [fact("session.started", {})] : []),
          fact("session.ended", { outcome: "completed", cause: { policy: reason } }),
        ]);
      },
    );
    if (closed.type !== "replayed") break;
  }
  const closed: string[] = [];
  for (const ref of Object.values((await child.load()).view.childSessions)) {
    const descendant = await host.findChild(ref.sessionId);
    if (descendant) closed.push(...(await finalizeSessionTree(descendant, host, "parent-ended")));
  }
  closed.push(child.sessionId);
  return closed;
}
