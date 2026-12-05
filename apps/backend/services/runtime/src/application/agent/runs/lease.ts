import { setTimeout as delay } from "node:timers/promises";

import { RuntimeTurnAttemptOwnershipConflictError } from "@repo/agent-runtime";
import { and, eq, gt } from "drizzle-orm";

import { logger } from "../../../infrastructure/observability/logger.js";
import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionTurnLeases } from "../../../infrastructure/persistence/schema.js";
import { RUN_LEASE_MS } from "./lease-policy.js";
import {
  assertRunLease,
  cancelWaitingAgentRun,
  claimCloudTurnRecovery,
  getAgentRunById,
  listOrphanedRuns,
  prepareClaimedTurnRecovery,
  requestAgentRunCancellation,
  settleInterruptedTurnRecovery,
  type CloudRecoveryClaim,
  type RunLeaseToken,
} from "./physical.js";
import { markSandboxExecutionsReleasing, reconcileSandboxExecutions } from "./sandbox-executions.js";

const controllers = new Map<
  string,
  {
    token: RunLeaseToken;
    controller: AbortController;
    heartbeat: ReturnType<typeof setInterval>;
    cancellationPoll: ReturnType<typeof setInterval>;
    completion: { promise: Promise<void>; resolve: () => void };
  }
>();
const CANCELLATION_POLL_MS = 1_000;
const CANCELLATION_WAIT_MS = 30_000;
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

export type RunAbortKind = "user-cancelled" | "ownership-lost";

class RunAbortError extends Error {
  override readonly name = "AbortError";

  constructor(readonly kind: RunAbortKind) {
    super(kind === "user-cancelled" ? "agent run cancelled" : "agent run ownership was lost");
  }
}

export function runAbortKind(signal: AbortSignal): RunAbortKind | undefined {
  return signal.reason instanceof RunAbortError ? signal.reason.kind : undefined;
}

export function registerRunController(token: RunLeaseToken): AbortSignal {
  const runId = token.runId;
  const previous = controllers.get(runId);
  if (previous?.token.attemptEpoch === token.attemptEpoch) return previous.controller.signal;
  if (previous && previous.token.attemptEpoch > token.attemptEpoch) {
    return AbortSignal.abort(new RunAbortError("ownership-lost"));
  }
  if (previous) {
    previous.completion.resolve();
    previous.controller.abort(new RunAbortError("ownership-lost"));
    clearInterval(previous.heartbeat);
    clearInterval(previous.cancellationPoll);
  }
  const controller = new AbortController();
  const loseOwnership = (error?: unknown) => {
    if (error) logger.error({ err: error, runId, attemptEpoch: token.attemptEpoch.toString() }, "run lease lost");
    if (!controller.signal.aborted) {
      controller.abort(new RunAbortError("ownership-lost"));
    }
  };
  const heartbeat = setInterval(() => {
    const now = new Date();
    void getDb()
      .update(sessionTurnLeases)
      .set({
        heartbeatAt: now,
        expiresAt: new Date(now.getTime() + RUN_LEASE_MS),
      })
      .where(
        and(
          eq(sessionTurnLeases.turnId, runId),
          eq(sessionTurnLeases.attemptEpoch, token.attemptEpoch),
          gt(sessionTurnLeases.expiresAt, now),
        ),
      )
      .returning({ runId: sessionTurnLeases.turnId })
      .then((rows) => {
        if (rows.length !== 1) loseOwnership();
      })
      .catch(loseOwnership);
  }, 60_000);
  const cancellationPoll = setInterval(() => {
    void Promise.all([assertRunLease(token), getAgentRunById(runId, token.sessionId)])
      .then(([, run]) => {
        if (run?.status === "cancelling") {
          controller.abort(new RunAbortError("user-cancelled"));
        }
      })
      .catch(loseOwnership);
  }, CANCELLATION_POLL_MS);
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  controllers.set(runId, { token, controller, heartbeat, cancellationPoll, completion: { promise, resolve } });
  return controller.signal;
}

export function abortRun(runId: string, reason: unknown): boolean {
  const controller = controllers.get(runId)?.controller;
  if (!controller || controller.signal.aborted) return false;
  controller.abort(reason);
  return true;
}

export async function releaseRun(token: RunLeaseToken): Promise<void> {
  const runId = token.runId;
  const active = controllers.get(runId);
  try {
    await getDb()
      .delete(sessionTurnLeases)
      .where(
        and(
          eq(sessionTurnLeases.sessionId, token.sessionId),
          eq(sessionTurnLeases.turnId, runId),
          eq(sessionTurnLeases.attemptEpoch, token.attemptEpoch),
        ),
      );
  } finally {
    if (active?.token.attemptEpoch === token.attemptEpoch && controllers.get(runId) === active) {
      clearInterval(active.heartbeat);
      clearInterval(active.cancellationPoll);
      controllers.delete(runId);
      active.completion.resolve();
    }
  }
}

export async function cancelRun(sessionId: string, runId: string): Promise<boolean> {
  const waiting = await cancelWaitingAgentRun(sessionId, runId);
  if (waiting === "missing") return false;
  if (waiting === "cancelled" || waiting === "terminal") return true;
  await requestAgentRunCancellation(sessionId, runId);
  const deadline = Date.now() + CANCELLATION_WAIT_MS;
  while (Date.now() < deadline) {
    const active = controllers.get(runId);
    if (active) {
      active.controller.abort(new RunAbortError("user-cancelled"));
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
    if (!current || TERMINAL_RUN_STATUSES.has(current.status)) return true;
    await delay(CANCELLATION_POLL_MS);
  }
  return false;
}

export type ClaimedTurnRecoveryRunner = (recovery: Extract<CloudRecoveryClaim, { state: "claimed" }>) => Promise<void>;

interface OrphanRunReconcilerDependencies {
  list(now: Date): ReturnType<typeof listOrphanedRuns>;
  claim(runId: string, now: Date): ReturnType<typeof claimCloudTurnRecovery>;
  markReleasing(input: Array<{ sessionId: string; turnId: string }>): Promise<void>;
  reconcileSandboxes(): Promise<void>;
  prepareClaimed?(
    recovery: Extract<CloudRecoveryClaim, { state: "claimed" }>,
  ): Promise<Extract<CloudRecoveryClaim, { state: "claimed" }>>;
  settleInterrupted(recovery: Extract<CloudRecoveryClaim, { state: "interrupted" }>): Promise<void>;
}

const orphanRunReconcilerDefaults: OrphanRunReconcilerDependencies = {
  list: listOrphanedRuns,
  claim: claimCloudTurnRecovery,
  markReleasing: markSandboxExecutionsReleasing,
  reconcileSandboxes: reconcileSandboxExecutions,
  prepareClaimed: prepareClaimedTurnRecovery,
  settleInterrupted: settleInterruptedTurnRecovery,
};

export async function reconcileOrphanedRuns(
  recoverClaimed: ClaimedTurnRecoveryRunner,
  deps: OrphanRunReconcilerDependencies = orphanRunReconcilerDefaults,
): Promise<void> {
  const now = new Date();
  const orphaned = await deps.list(now);
  if (orphaned.length === 0) {
    return;
  }
  const outcomes = await Promise.all(orphaned.map(async (run) => ({ run, recovery: await deps.claim(run.id, now) })));
  const interrupted = outcomes.filter(
    (outcome): outcome is typeof outcome & { recovery: Extract<CloudRecoveryClaim, { state: "interrupted" }> } =>
      outcome.recovery?.state === "interrupted",
  );
  const claimed = outcomes.flatMap((outcome) => (outcome.recovery?.state === "claimed" ? [outcome.recovery] : []));
  for (const { recovery } of interrupted) {
    await deps.settleInterrupted(recovery).catch((error) => {
      if (error instanceof RuntimeTurnAttemptOwnershipConflictError) return;
      throw error;
    });
  }
  if (interrupted.length > 0) {
    await deps.markReleasing(interrupted.map(({ run }) => ({ sessionId: run.sessionId, turnId: run.id })));
  }
  if (interrupted.length > 0 || claimed.length > 0) {
    // Old-attempt sandboxes are finalized or released before a replacement host
    // starts. The new attempt lease makes the old writer mechanically obsolete.
    await deps.reconcileSandboxes();
  }
  const ready: typeof claimed = [];
  for (const recovery of claimed) {
    try {
      ready.push(deps.prepareClaimed ? await deps.prepareClaimed(recovery) : recovery);
    } catch (error) {
      logger.error(
        { err: error, runId: recovery.token.runId, attemptEpoch: recovery.token.attemptEpoch.toString() },
        "claimed Turn workspace handoff is incomplete",
      );
    }
  }
  for (const recovery of ready) {
    void recoverClaimed(recovery).catch((error) =>
      logger.error(
        { err: error, runId: recovery.token.runId, attemptEpoch: recovery.token.attemptEpoch.toString() },
        "claimed Turn recovery failed",
      ),
    );
  }
  logger.info({ interrupted: interrupted.length, resumed: ready.length }, "reconciled orphaned runs");
}

const ORPHAN_RECONCILE_MS = 5 * 60_000;
let orphanReconcileTimer: ReturnType<typeof setInterval> | null = null;

export function startOrphanRunReconciler(recoverClaimed: ClaimedTurnRecoveryRunner): void {
  if (orphanReconcileTimer) {
    return;
  }
  orphanReconcileTimer = setInterval(() => {
    void reconcileOrphanedRuns(recoverClaimed).catch((error) =>
      logger.error({ err: error }, "periodic orphan run reconcile failed"),
    );
  }, ORPHAN_RECONCILE_MS);
  orphanReconcileTimer.unref();
}
