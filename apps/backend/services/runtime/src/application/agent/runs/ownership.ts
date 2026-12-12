import { TurnAbortError } from "@repo/agent-runtime";
import { and, desc, eq, gt, sql } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import {
  sessions,
  sessionTurns,
  sessionTurnAttempts,
  sessionTurnLeases,
} from "../../../infrastructure/persistence/schema.js";
import { ConflictError } from "../../errors.js";

export interface RunLeaseToken {
  readonly sessionId: string;
  readonly runId: string;
  readonly attemptEpoch: bigint;
}

export type RuntimeTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export async function requireOwnedAttempt(tx: RuntimeTransaction, token: RunLeaseToken) {
  await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, token.sessionId)).for("update");
  const [lease] = await tx
    .select()
    .from(sessionTurnLeases)
    .where(eq(sessionTurnLeases.sessionId, token.sessionId))
    .for("update");
  const [attempt] = await tx
    .select()
    .from(sessionTurnAttempts)
    .where(and(eq(sessionTurnAttempts.sessionId, token.sessionId), eq(sessionTurnAttempts.turnId, token.runId)))
    .orderBy(desc(sessionTurnAttempts.attemptEpoch))
    .limit(1)
    .for("update");
  const [clock] = await tx
    .select({ valid: sql<boolean>`${sessionTurnLeases.expiresAt} > clock_timestamp()` })
    .from(sessionTurnLeases)
    .innerJoin(
      sessionTurns,
      and(eq(sessionTurns.sessionId, sessionTurnLeases.sessionId), eq(sessionTurns.id, sessionTurnLeases.turnId)),
    )
    .where(and(eq(sessionTurnLeases.sessionId, token.sessionId), eq(sessionTurns.status, "running")));
  if (attempt?.attemptEpoch === token.attemptEpoch && attempt.status === "cancelling")
    throw new TurnAbortError("user-cancelled");
  if (
    lease?.turnId !== token.runId ||
    lease.attemptEpoch !== token.attemptEpoch ||
    attempt?.status !== "running" ||
    attempt.attemptEpoch !== token.attemptEpoch ||
    !clock?.valid
  )
    throw new ConflictError("agent run ownership was lost", "run_lease_lost");
  return attempt;
}

export function withRunLease<T>(
  token: RunLeaseToken,
  operation: (tx: RuntimeTransaction, attempt: Awaited<ReturnType<typeof requireOwnedAttempt>>) => Promise<T>,
): Promise<T> {
  return getDb().transaction(async (tx) => {
    const attempt = await requireOwnedAttempt(tx, token);
    return operation(tx, attempt);
  });
}

/** Cancellation and lease validity come from one database snapshot. */
export async function assertRunLease(token: RunLeaseToken) {
  const [owner] = await getDb()
    .select({ status: sessionTurnAttempts.status })
    .from(sessionTurnLeases)
    .innerJoin(
      sessionTurnAttempts,
      and(
        eq(sessionTurnAttempts.sessionId, sessionTurnLeases.sessionId),
        eq(sessionTurnAttempts.turnId, sessionTurnLeases.turnId),
        eq(sessionTurnAttempts.attemptEpoch, sessionTurnLeases.attemptEpoch),
      ),
    )
    .where(
      and(
        eq(sessionTurnLeases.sessionId, token.sessionId),
        eq(sessionTurnLeases.turnId, token.runId),
        eq(sessionTurnLeases.attemptEpoch, token.attemptEpoch),
        gt(sessionTurnLeases.expiresAt, sql`clock_timestamp()`),
      ),
    );
  if (!owner) throw new TurnAbortError("ownership-lost");
  if (owner.status === "cancelling") throw new TurnAbortError("user-cancelled");
}

export async function releaseRunLease(token: RunLeaseToken): Promise<void> {
  await getDb()
    .delete(sessionTurnLeases)
    .where(
      and(
        eq(sessionTurnLeases.sessionId, token.sessionId),
        eq(sessionTurnLeases.turnId, token.runId),
        eq(sessionTurnLeases.attemptEpoch, token.attemptEpoch),
      ),
    );
}
