import { setTimeout as delay } from "node:timers/promises";

import { periodic, type Stop, stopTogether } from "@backend/platform-node/lifecycle";
import { TurnAbortError } from "@repo/runtime-core";
import { and, eq, gt, sql } from "drizzle-orm";

import { RUN_LEASE_MS } from "../../../application/agent/runs/lease-policy.js";
import type { RunLeaseToken } from "../../../application/agent/runs/ports.js";
import { logger } from "../../observability/logger.js";
import { getDb } from "../../persistence/index.js";
import { assertRunLease, releaseRunLease } from "../../persistence/ownership.js";
import { getAgentRunById, requestAgentRunCancellation } from "../../persistence/physical.js";
import { sessionTurnLeases } from "../../persistence/schema.js";

const controllers = new Map<
  string,
  {
    token: RunLeaseToken;
    controller: AbortController;
    heartbeat: Stop;
    cancellationPoll: Stop;
    completion: { promise: Promise<void>; resolve: () => void };
  }
>();
const CANCELLATION_POLL_MS = 1_000;
const CANCELLATION_WAIT_MS = 30_000;

export function registerRunController(token: RunLeaseToken): AbortSignal {
  const runId = token.runId;
  const previous = controllers.get(runId);
  if (previous?.token.attemptEpoch === token.attemptEpoch) return previous.controller.signal;
  if (previous && previous.token.attemptEpoch > token.attemptEpoch) {
    return AbortSignal.abort(new TurnAbortError("ownership-lost"));
  }
  if (previous) {
    previous.completion.resolve();
    previous.controller.abort(new TurnAbortError("ownership-lost"));
    void stopTogether([previous.heartbeat, previous.cancellationPoll]).catch((err) =>
      logger.error({ err, runId }, "previous lease shutdown failed"),
    );
  }
  const controller = new AbortController();
  const loseOwnership = (error?: unknown) => {
    if (error) logger.error({ err: error, runId, attemptEpoch: token.attemptEpoch.toString() }, "run lease lost");
    if (!controller.signal.aborted) {
      controller.abort(new TurnAbortError("ownership-lost"));
    }
  };
  const heartbeat = periodic(
    60_000,
    async () => {
      const rows = await getDb()
        .update(sessionTurnLeases)
        .set({
          heartbeatAt: sql`clock_timestamp()`,
          expiresAt: sql`clock_timestamp()+${RUN_LEASE_MS} * interval '1 millisecond'`,
        })
        .where(
          and(
            eq(sessionTurnLeases.sessionId, token.sessionId),
            eq(sessionTurnLeases.turnId, runId),
            eq(sessionTurnLeases.attemptEpoch, token.attemptEpoch),
            gt(sessionTurnLeases.expiresAt, sql`clock_timestamp()`),
          ),
        )
        .returning({ runId: sessionTurnLeases.turnId });
      if (rows.length !== 1) loseOwnership();
    },
    loseOwnership,
  );
  const cancellationPoll = periodic(
    CANCELLATION_POLL_MS,
    () => assertRunLease(token),
    (error) => {
      if (error instanceof TurnAbortError) controller.abort(error);
      else loseOwnership(error);
    },
  );
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  controllers.set(runId, { token, controller, heartbeat, cancellationPoll, completion: { promise, resolve } });
  return controller.signal;
}

export function abortRun(token: RunLeaseToken, reason: unknown): boolean {
  const active = controllers.get(token.runId);
  if (active?.token.attemptEpoch !== token.attemptEpoch || active.controller.signal.aborted) return false;
  active.controller.abort(reason);
  return true;
}

export async function releaseRun(token: RunLeaseToken): Promise<void> {
  const runId = token.runId;
  const active = controllers.get(runId);
  try {
    if (active?.token.attemptEpoch === token.attemptEpoch) {
      await stopTogether([active.heartbeat, active.cancellationPoll]);
    }
    await releaseRunLease(token);
  } finally {
    if (active?.token.attemptEpoch === token.attemptEpoch && controllers.get(runId) === active) {
      controllers.delete(runId);
      active.completion.resolve();
    }
  }
}

export async function cancelRun(sessionId: string, runId: string) {
  const target = await requestAgentRunCancellation(sessionId, runId);
  if (target === "missing") return null;
  if (target === "terminal") return getAgentRunById(runId, sessionId);
  const deadline = Date.now() + CANCELLATION_WAIT_MS;
  while (Date.now() < deadline) {
    const active = controllers.get(runId);
    if (active?.token.attemptEpoch === target.attemptEpoch && active.token.sessionId === sessionId) {
      active.controller.abort(new TurnAbortError("user-cancelled"));
      const remaining = deadline - Date.now();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          active.completion.promise,
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, remaining);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
      continue;
    }
    const current = await getAgentRunById(runId, sessionId);
    // An interrupted attempt can still have an unsettled logical Turn.
    if (!current || current.completedAt !== null) return current;
    await delay(CANCELLATION_POLL_MS);
  }
  return getAgentRunById(runId, sessionId);
}
