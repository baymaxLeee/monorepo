import { createHash } from "node:crypto";

import {
  settleOwnedTurn,
  runtimeErrorInfo,
  normalizePersistedTurnPluginSnapshot,
  runSessionLoop,
  admitTurnOwner,
  TurnAdmissionError,
  type TurnSubmission,
  SessionRecovery,
  type RecoveryClaim,
  type RuntimeSessionCommit,
  RuntimeTurnAttemptOwnershipConflictError,
  toPersistedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type ResolvedTurnPluginSnapshot,
  type RuntimeTurnAttemptRecord,
  type TurnRecovery,
  type ContextProjectionBinding,
} from "@repo/agent-runtime";
import { and, desc, eq, sql } from "drizzle-orm";

import { getDb, getSql } from "../../../infrastructure/persistence/index.js";
import {
  sessionCommits,
  sessionModelRuns,
  sessionSettings,
  sessionTurnAttempts,
  sessionTurnLeases,
  sessionTurnPluginSnapshots,
  sessionTurnRecoveryBoundaries,
  sessionTurnSandboxExecutions,
  sessionTurns,
  sessions,
} from "../../../infrastructure/persistence/schema.js";
import { foldStoredCommits } from "../../../infrastructure/persistence/session-journal.js";
import { ConflictError, NotFoundError } from "../../errors.js";
import type { ModelRunSettings } from "../../model-run-settings.js";
import { getSessionRecord, runtimeSession, type SessionRecord } from "../../session-runtime.js";
import { workspaceContentDigest } from "../context/model-context.js";
import { RUN_LEASE_MS } from "./lease-policy.js";
import { requireOwnedAttempt, withRunLease, type RunLeaseToken } from "./ownership.js";

export type AgentRunOperation = TurnSubmission["operation"] | "recovery";

export interface TurnRecoveryBoundary extends ContextProjectionBinding {
  runId: string;
  attemptEpoch: bigint;
  modelRunId?: string;
  sessionId: string;
  settingsRevision: bigint;
  snapshot: PersistedTurnRecoverySnapshot;
}

export type CloudRecoveryClaim = RecoveryClaim<
  RunLeaseToken,
  {
    boundary: TurnRecovery<TurnRecoveryBoundary>;
    modelRunSettings: ModelRunSettings;
  }
>;

export interface ClaimedSessionTurn {
  readonly session: SessionRecord;
  readonly token: RunLeaseToken;
  readonly startedAt: string;
  readonly historyRevision: number;
  readonly modelRunSettings: ModelRunSettings;
  readonly acquired: true;
  readonly recoverySnapshot: PersistedTurnRecoverySnapshot;
}

function stableId(prefix: string, ...values: string[]): string {
  return createHash("sha256")
    .update([prefix, ...values].join("\0"))
    .digest("hex")
    .slice(0, 32);
}

function claimedSessionTurn(
  session: SessionRecord,
  attempt: RuntimeTurnAttemptRecord,
  recoverySnapshot: PersistedTurnRecoverySnapshot,
): ClaimedSessionTurn {
  const token = { sessionId: session.id, runId: attempt.turnId, attemptEpoch: BigInt(attempt.attemptEpoch) };
  return {
    acquired: true,
    session,
    token,
    startedAt: attempt.startedAt,
    historyRevision: attempt.historyRevision,
    modelRunSettings: modelRunSettings(session, token.runId, token.attemptEpoch),
    recoverySnapshot,
  };
}

function physicalOwner(session: SessionRecord, recoverySnapshot: PersistedTurnRecoverySnapshot) {
  return {
    settingsRevision: Number(session.currentSettingsRevision),
    recoverySnapshot,
  };
}

export async function claimSessionTurn(
  input: Omit<TurnSubmission, "deliveryId"> & {
    readonly session: SessionRecord;
    readonly requestId: string;
    readonly recoverySnapshot: PersistedTurnRecoverySnapshot;
  },
) {
  const { session, requestId, recoverySnapshot, ...request } = input;
  const deliveryId = stableId("delivery", session.id, requestId);
  try {
    const claim = await admitTurnOwner(
      runtimeSession(session.id),
      { ...request, deliveryId },
      physicalOwner(session, recoverySnapshot),
    );
    if (claim.acquired) return claimedSessionTurn(session, claim.attempt, recoverySnapshot);
    const existing = await getAgentRunById(claim.turnId, session.id);
    if (!existing) throw new NotFoundError("previously admitted Turn no longer exists");
    return {
      acquired: false as const,
      runId: existing.id,
      attemptEpoch: existing.attemptEpoch,
      streaming: existing.completedAt === null,
    };
  } catch (error) {
    if (error instanceof TurnAdmissionError) {
      if (error.code === "target_not_found") throw new NotFoundError(error.message);
      throw new ConflictError(
        error.message,
        error.code,
        error.code === "history_revision_conflict"
          ? {
              expected_revision: request.expectedRevision,
              current_revision: error.currentRevision,
            }
          : {},
      );
    }
    if (error instanceof RuntimeTurnAttemptOwnershipConflictError) {
      throw new ConflictError("this session already has an active run", "active_run_exists");
    }
    throw error;
  }
}

/** Resolve host capabilities only for a runnable Delivery. No capability is
 * given to an idle mailbox or a contender that loses the atomic claim. */
export async function bootCloudTurn<T extends { snapshot: PersistedTurnRecoverySnapshot }>(
  sessionId: string,
  prepare: (session: SessionRecord) => Promise<T>,
  resume: (turnId: string) => Promise<void>,
) {
  const claimed = await runSessionLoop(runtimeSession(sessionId), {
    resume,
    async prepare() {
      const session = await getSessionRecord(sessionId);
      const value = await prepare(session);
      return { physical: physicalOwner(session, value.snapshot), prepared: { session, value } };
    },
  });
  if (!claimed) return null;
  const { session, value } = claimed.prepared;
  return { claim: claimedSessionTurn(session, claimed.attempt, value.snapshot), prepared: value };
}

function modelRunSettings(session: SessionRecord, turnId: string, attemptEpoch: bigint): ModelRunSettings {
  return {
    sessionId: session.id,
    turnId,
    attemptEpoch,
    revision: session.currentSettingsRevision,
    providerId: session.providerId,
    model: session.model,
    reasoningEffort: session.reasoningEffort as ModelRunSettings["reasoningEffort"],
    authorizationMode: session.authorizationMode as ModelRunSettings["authorizationMode"],
  };
}

export async function settleSessionTurnAttempt(
  token: RunLeaseToken,
  input:
    | { readonly status: "failed"; readonly error: unknown }
    | { readonly status: "cancelled"; readonly reason: string },
): Promise<void> {
  await settleOwnedTurn(
    runtimeSession(token.sessionId),
    { turnId: token.runId, attemptEpoch: Number(token.attemptEpoch) },
    input.status === "failed" ? { status: "failed", error: runtimeErrorInfo(input.error) } : input,
  );
}

/** Park a physical writer. The journal owns the open condition. */
export async function parkTurnAttempt(token: RunLeaseToken, binding: ContextProjectionBinding): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [session] = await tx
      .select({ position: sessions.nextCommitPosition })
      .from(sessions)
      .where(eq(sessions.id, token.sessionId))
      .for("update");
    if (!session || Number(session.position) !== binding.historyRevision) return false;
    await requireOwnedAttempt(tx, token);
    const [saved] = await tx
      .update(sessionTurnRecoveryBoundaries)
      .set({
        attemptEpoch: token.attemptEpoch,
        modelRunId: null,
        historyRevision: BigInt(binding.historyRevision),
        commitPosition: binding.historyRevision - 1,
        historyDigest: binding.historyDigest,
        workspaceDigest: binding.workspaceDigest,
        instructionDigest: binding.instructionDigest,
        toolCatalogDigest: binding.toolCatalogDigest,
        compactorVersion: binding.compactorVersion,
        remoteBindingJson: binding.remoteBinding,
        createdAt: new Date(),
      })
      .where(
        and(
          eq(sessionTurnRecoveryBoundaries.sessionId, token.sessionId),
          eq(sessionTurnRecoveryBoundaries.turnId, token.runId),
        ),
      )
      .returning({ turnId: sessionTurnRecoveryBoundaries.turnId });
    if (!saved) throw new Error("Cannot park a Turn without its recovery settings");
    const updated = await tx
      .update(sessionTurnAttempts)
      .set({
        status: "waiting",
        endedAt: new Date(),
        errorJson: null,
      })
      .where(
        and(
          eq(sessionTurnAttempts.sessionId, token.sessionId),
          eq(sessionTurnAttempts.turnId, token.runId),
          eq(sessionTurnAttempts.attemptEpoch, token.attemptEpoch),
          eq(sessionTurnAttempts.status, "running"),
        ),
      )
      .returning({ turnId: sessionTurnAttempts.turnId });
    if (updated.length !== 1) throw new ConflictError("agent run ownership was lost", "run_lease_lost");
    await tx
      .delete(sessionTurnLeases)
      .where(
        and(
          eq(sessionTurnLeases.sessionId, token.sessionId),
          eq(sessionTurnLeases.turnId, token.runId),
          eq(sessionTurnLeases.attemptEpoch, token.attemptEpoch),
        ),
      );
    return true;
  });
}

/** Select the latest epoch and record Stop under the same locks as park,
 * admission and recovery. A parked Turn has no process to signal. */
export async function requestAgentRunCancellation(sessionId: string, runId: string) {
  const result = await getDb().transaction(async (tx) => {
    await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).for("update");
    const [turn] = await tx
      .select({ status: sessionTurns.status })
      .from(sessionTurns)
      .where(and(eq(sessionTurns.sessionId, sessionId), eq(sessionTurns.id, runId)));
    if (!turn) return "missing" as const;
    if (turn.status !== "running") return "terminal" as const;
    const [lease] = await tx
      .select()
      .from(sessionTurnLeases)
      .where(eq(sessionTurnLeases.sessionId, sessionId))
      .for("update");
    const [attempt] = await tx
      .select()
      .from(sessionTurnAttempts)
      .where(and(eq(sessionTurnAttempts.sessionId, sessionId), eq(sessionTurnAttempts.turnId, runId)))
      .orderBy(desc(sessionTurnAttempts.attemptEpoch))
      .limit(1)
      .for("update");
    if (!attempt) return "missing" as const;
    const { attemptEpoch } = attempt;
    await tx
      .update(sessionTurnAttempts)
      .set({ status: "cancelling" })
      .where(
        and(
          eq(sessionTurnAttempts.sessionId, sessionId),
          eq(sessionTurnAttempts.turnId, runId),
          eq(sessionTurnAttempts.attemptEpoch, attemptEpoch),
        ),
      );
    const [clock] = await tx
      .select({ valid: sql<boolean>`${sessionTurnLeases.expiresAt}>clock_timestamp()` })
      .from(sessionTurnLeases)
      .where(eq(sessionTurnLeases.sessionId, sessionId));
    return {
      token: { sessionId, runId, attemptEpoch },
      live: lease?.turnId === runId && lease.attemptEpoch === attemptEpoch && clock?.valid,
    };
  });
  if (typeof result === "string") return result;
  if (result.live) return result.token;
  try {
    await settleSessionTurnAttempt(result.token, { status: "cancelled", reason: "user-cancelled" });
  } catch (error) {
    if (!(error instanceof RuntimeTurnAttemptOwnershipConflictError)) throw error;
    if ((await getAgentRunById(runId, sessionId))?.completedAt == null) return result.token;
  }
  return "terminal" as const;
}

/** A wake hint, never a Turn decision. A parked prefix needs new facts.
 * Delegated inboxes without an active Turn are driven by their parent. */
export async function listPendingSessions() {
  return getSql()<{ id: string }[]>`
    SELECT s.id FROM sessions s
    LEFT JOIN session_turns t ON t.session_id = s.id AND t.status = 'running'
    LEFT JOIN session_turn_leases l ON l.session_id = s.id
    LEFT JOIN session_turn_recovery_boundaries b ON b.session_id = s.id AND b.turn_id = t.id
    WHERE (l.expires_at IS NULL OR l.expires_at <= clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM session_turn_sandbox_executions e WHERE e.session_id = s.id AND e.state <> 'released')
      AND (
        (t.id IS NULL AND s.has_queued_turn AND NOT EXISTS (SELECT 1 FROM session_child_sessions c WHERE c.id = s.id))
        OR (t.id IS NOT NULL AND (
          b.history_revision IS DISTINCT FROM s.next_commit_position OR
          (SELECT a.status FROM session_turn_attempts a
           WHERE a.session_id = s.id AND a.turn_id = t.id ORDER BY a.attempt_epoch DESC LIMIT 1) IS DISTINCT FROM 'waiting'
        ))
      )
  `;
}

/** Fence an orphaned physical writer. A committed recovery boundary creates a
 * replacement attempt even when an Effect is unresolved: the replacement
 * re-enters SessionCommands and reconciles the claim before doing new work. */
export async function claimCloudTurnRecovery(runId: string): Promise<CloudRecoveryClaim | null> {
  return getDb().transaction(async (tx) => {
    // Serialize with journal writers before touching the Turn, lease or attempt.
    const [owner] = await tx
      .select({ id: sessions.id, position: sessions.nextCommitPosition })
      .from(sessions)
      .innerJoin(sessionTurns, eq(sessionTurns.sessionId, sessions.id))
      .where(eq(sessionTurns.id, runId))
      .for("update", { of: sessions });
    if (!owner) return null;
    const [turn] = await tx
      .select()
      .from(sessionTurns)
      .where(and(eq(sessionTurns.sessionId, owner.id), eq(sessionTurns.id, runId)));
    if (!turn || turn.status !== "running") return null;
    const [lease] = await tx
      .select()
      .from(sessionTurnLeases)
      .where(and(eq(sessionTurnLeases.sessionId, turn.sessionId), eq(sessionTurnLeases.turnId, runId)))
      .for("update");
    const [attempt] = await tx
      .select()
      .from(sessionTurnAttempts)
      .where(and(eq(sessionTurnAttempts.sessionId, turn.sessionId), eq(sessionTurnAttempts.turnId, runId)))
      .orderBy(desc(sessionTurnAttempts.attemptEpoch))
      .limit(1)
      .for("update");
    const [clock] = await tx
      .select({
        now: sql<Date>`clock_timestamp()`.mapWith(sessions.createdAt),
        live: sql<boolean>`${sessionTurnLeases.expiresAt}>clock_timestamp()`,
      })
      .from(sessions)
      .leftJoin(sessionTurnLeases, eq(sessionTurnLeases.sessionId, sessions.id))
      .where(eq(sessions.id, owner.id));
    if (lease && clock?.live) return null;
    const now = clock.now;
    if (!attempt) throw new Error(`Session Turn ${runId} has no physical attempt`);

    const [boundary] = await tx
      .select()
      .from(sessionTurnRecoveryBoundaries)
      .where(
        and(
          eq(sessionTurnRecoveryBoundaries.sessionId, turn.sessionId),
          eq(sessionTurnRecoveryBoundaries.turnId, runId),
        ),
      )
      .limit(1);
    if (lease) {
      await tx
        .delete(sessionTurnLeases)
        .where(and(eq(sessionTurnLeases.sessionId, turn.sessionId), eq(sessionTurnLeases.turnId, runId)));
    }
    const rows =
      attempt.status === "waiting"
        ? await tx
            .select({
              position: sessionCommits.position,
              digest: sessionCommits.digest,
              line_json: sessionCommits.lineJson,
            })
            .from(sessionCommits)
            .where(eq(sessionCommits.sessionId, turn.sessionId))
            .orderBy(sessionCommits.position)
        : undefined;
    const [interruptionCount] = await tx
      .select({ value: sql<number>`count(*)::integer` })
      .from(sessionTurnAttempts)
      .where(
        and(
          eq(sessionTurnAttempts.sessionId, turn.sessionId),
          eq(sessionTurnAttempts.turnId, runId),
          eq(sessionTurnAttempts.status, "interrupted"),
        ),
      );
    const view = rows
      ? foldStoredCommits(
          turn.sessionId,
          rows as Array<{
            position: number;
            digest: string;
            line_json: RuntimeSessionCommit["line"];
          }>,
          Number(owner.position),
        )
      : undefined;
    const [admission] = boundary
      ? []
      : await tx
          .select()
          .from(sessionTurnAttempts)
          .where(and(eq(sessionTurnAttempts.sessionId, turn.sessionId), eq(sessionTurnAttempts.turnId, runId)))
          .orderBy(sessionTurnAttempts.attemptEpoch)
          .limit(1);
    const provisional =
      !boundary && admission?.recoverySnapshotJson
        ? ({
            runId,
            attemptEpoch: attempt.attemptEpoch,
            sessionId: turn.sessionId,
            historyRevision: Number(owner.position),
            settingsRevision: attempt.settingsRevision,
            snapshot: admission.recoverySnapshotJson,
            provisional: true,
          } satisfies TurnRecovery<TurnRecoveryBoundary>)
        : undefined;
    const recovery = SessionRecovery.classify({
      boundary: boundary ? recoveryBoundary(boundary) : provisional,
      interruptedAttempts: interruptionCount?.value ?? 0,
      status: attempt.status,
      previousError: attempt.errorJson,
      turnId: runId,
      view,
    });
    if (recovery.state === "stable") return recovery;
    if (recovery.state === "interrupted") {
      const { settlement } = recovery;
      await tx
        .update(sessionTurnAttempts)
        .set({
          status: "interrupted",
          endedAt: now,
          errorJson:
            settlement.status === "failed"
              ? settlement.error
              : {
                  code: "RECOVERY_CANCELLED",
                  message: settlement.reason,
                },
        })
        .where(
          and(
            eq(sessionTurnAttempts.sessionId, turn.sessionId),
            eq(sessionTurnAttempts.turnId, runId),
            eq(sessionTurnAttempts.attemptEpoch, attempt.attemptEpoch),
          ),
        );
      return {
        state: "interrupted",
        token: { sessionId: turn.sessionId, runId, attemptEpoch: attempt.attemptEpoch },
        settlement,
      };
    }
    // Cleanup owns the old environment through its terminal receipt. Never
    // charge a fresh physical attempt for time spent awaiting that receipt.
    const [pending] = await tx
      .select({ id: sessionTurnSandboxExecutions.turnId })
      .from(sessionTurnSandboxExecutions)
      .where(
        and(
          eq(sessionTurnSandboxExecutions.sessionId, turn.sessionId),
          sql`${sessionTurnSandboxExecutions.state}<>'released'`,
        ),
      )
      .limit(1);
    if (pending) return null;
    const attemptEpoch = attempt.attemptEpoch + 1n;
    if (attempt.status === "running")
      await tx
        .update(sessionTurnAttempts)
        .set({ status: "interrupted", endedAt: now, errorJson: { message: "attempt lease expired" } })
        .where(
          and(
            eq(sessionTurnAttempts.sessionId, turn.sessionId),
            eq(sessionTurnAttempts.turnId, runId),
            eq(sessionTurnAttempts.attemptEpoch, attempt.attemptEpoch),
          ),
        );
    await tx.insert(sessionTurnAttempts).values({
      sessionId: turn.sessionId,
      turnId: runId,
      attemptEpoch,
      operation: "recovery",
      historyRevision: BigInt(recovery.boundary.historyRevision),
      settingsRevision: recovery.boundary.settingsRevision,
      status: "running",
      startedAt: now,
    });
    await tx.insert(sessionTurnLeases).values({
      sessionId: turn.sessionId,
      turnId: runId,
      attemptEpoch,
      heartbeatAt: sql`clock_timestamp()`,
      expiresAt: sql`clock_timestamp()+${RUN_LEASE_MS} * interval '1 millisecond'`,
    });
    const [settings] = await tx
      .select()
      .from(sessionSettings)
      .where(
        and(
          eq(sessionSettings.sessionId, turn.sessionId),
          eq(sessionSettings.revision, recovery.boundary.settingsRevision),
        ),
      );
    if (!settings) throw new Error("recovery settings revision does not exist");
    return {
      state: "claimed",
      token: { sessionId: turn.sessionId, runId, attemptEpoch },
      boundary: recovery.boundary,
      modelRunSettings: {
        sessionId: turn.sessionId,
        turnId: runId,
        attemptEpoch,
        revision: settings.revision,
        providerId: settings.providerId,
        model: settings.model,
        reasoningEffort: (settings.reasoningEffort ?? "medium") as ModelRunSettings["reasoningEffort"],
        authorizationMode: settings.authorizationMode as ModelRunSettings["authorizationMode"],
      },
    };
  });
}

export async function prepareClaimedTurnRecovery(
  recovery: Extract<CloudRecoveryClaim, { state: "claimed" }>,
): Promise<Extract<CloudRecoveryClaim, { state: "claimed" }>> {
  if (recovery.boundary.provisional) return recovery;
  const workspaceDigest = await workspaceContentDigest(recovery.token.sessionId);
  await withRunLease(recovery.token, async (tx) => {
    const [saved] = await tx
      .update(sessionTurnRecoveryBoundaries)
      .set({ workspaceDigest, attemptEpoch: recovery.token.attemptEpoch })
      .where(
        and(
          eq(sessionTurnRecoveryBoundaries.sessionId, recovery.token.sessionId),
          eq(sessionTurnRecoveryBoundaries.turnId, recovery.token.runId),
          eq(sessionTurnRecoveryBoundaries.attemptEpoch, recovery.boundary.attemptEpoch),
        ),
      )
      .returning({ id: sessionTurnRecoveryBoundaries.turnId });
    if (!saved) throw new ConflictError("Turn recovery point changed during workspace restoration");
  });
  return {
    ...recovery,
    boundary: { ...recovery.boundary, attemptEpoch: recovery.token.attemptEpoch, workspaceDigest },
  };
}

/** Commit the Kernel terminal outcome only while the interrupted attempt is
 * still the latest physical owner. A concurrently admitted replacement wins. */
export async function settleInterruptedTurnRecovery(
  recovery: Extract<CloudRecoveryClaim, { state: "interrupted" }>,
): Promise<void> {
  const { settlement, token } = recovery;
  await SessionRecovery.settle(
    runtimeSession(token.sessionId),
    { turnId: token.runId, attemptEpoch: Number(token.attemptEpoch) },
    settlement,
  );
}

export async function getAgentRunById(runId: string, sessionId?: string) {
  const filters = [eq(sessionTurns.id, runId)];
  if (sessionId !== undefined) filters.push(eq(sessionTurns.sessionId, sessionId));
  const [turn] = await getDb()
    .select()
    .from(sessionTurns)
    .where(and(...filters))
    .limit(1);
  if (!turn) return null;
  const [attempt] = await getDb()
    .select()
    .from(sessionTurnAttempts)
    .where(and(eq(sessionTurnAttempts.sessionId, turn.sessionId), eq(sessionTurnAttempts.turnId, turn.id)))
    .orderBy(desc(sessionTurnAttempts.attemptEpoch))
    .limit(1);
  return {
    id: turn.id,
    sessionId: turn.sessionId,
    status: turn.status === "running" ? (attempt?.status ?? "running") : (turn.outcome ?? "failed"),
    attemptEpoch: attempt?.attemptEpoch ?? 0n,
    startedAt: turn.startedAt.toISOString(),
    completedAt: turn.endedAt?.toISOString() ?? null,
  };
}

export async function isRunActive(sessionId: string): Promise<boolean> {
  const [turn] = await getDb()
    .select({ id: sessionTurns.id })
    .from(sessionTurns)
    .where(and(eq(sessionTurns.sessionId, sessionId), eq(sessionTurns.status, "running")))
    .limit(1);
  return turn !== undefined;
}

/** Read the logical Turn's first frozen plugin projection under the current physical lease. */
export async function readAgentRunPluginSnapshot(token: RunLeaseToken): Promise<PersistedTurnPluginSnapshot | null> {
  return withRunLease(token, async (tx) => {
    const [record] = await tx
      .select({ snapshot: sessionTurnPluginSnapshots.snapshot })
      .from(sessionTurnPluginSnapshots)
      .where(
        and(
          eq(sessionTurnPluginSnapshots.sessionId, token.sessionId),
          eq(sessionTurnPluginSnapshots.turnId, token.runId),
        ),
      )
      .limit(1);
    return record?.snapshot ? normalizePersistedTurnPluginSnapshot(record.snapshot) : null;
  });
}

export async function persistAgentRunPluginSnapshot(
  token: RunLeaseToken,
  resolved: ResolvedTurnPluginSnapshot,
): Promise<PersistedTurnPluginSnapshot> {
  const snapshot = toPersistedTurnPluginSnapshot(resolved);
  return withRunLease(token, async (tx) => {
    const value = {
      sessionId: token.sessionId,
      turnId: token.runId,
      attemptEpoch: token.attemptEpoch,
      snapshot,
      createdAt: new Date(),
    };
    await tx.insert(sessionTurnPluginSnapshots).values(value);
    return snapshot;
  });
}

function recoveryBoundary(row: typeof sessionTurnRecoveryBoundaries.$inferSelect): TurnRecoveryBoundary {
  return {
    runId: row.turnId,
    attemptEpoch: row.attemptEpoch,
    modelRunId: row.modelRunId ?? undefined,
    sessionId: row.sessionId,
    historyRevision: Number(row.historyRevision),
    settingsRevision: row.settingsRevision,
    historyDigest: row.historyDigest,
    instructionDigest: row.instructionDigest,
    toolCatalogDigest: row.toolCatalogDigest,
    workspaceDigest: row.workspaceDigest,
    compactorVersion: row.compactorVersion,
    remoteBinding: typeof row.remoteBindingJson === "string" ? row.remoteBindingJson : null,
    snapshot: row.snapshot,
  };
}

export async function latestTurnRecoveryBoundary(sessionId: string, turnId: string): Promise<TurnRecoveryBoundary> {
  const [row] = await getDb()
    .select()
    .from(sessionTurnRecoveryBoundaries)
    .where(
      and(eq(sessionTurnRecoveryBoundaries.sessionId, sessionId), eq(sessionTurnRecoveryBoundaries.turnId, turnId)),
    )
    .limit(1);
  if (!row) throw new Error(`Session Turn ${turnId} has no recovery boundary`);
  return recoveryBoundary(row);
}

export async function persistTurnRecoveryBoundary(
  token: RunLeaseToken,
  input: Omit<TurnRecoveryBoundary, "runId" | "attemptEpoch" | "settingsRevision"> & {
    modelRunId?: string | null;
  },
): Promise<TurnRecoveryBoundary> {
  return withRunLease(token, async (tx) => {
    const [attempt] = await tx
      .select()
      .from(sessionTurnAttempts)
      .where(
        and(
          eq(sessionTurnAttempts.sessionId, token.sessionId),
          eq(sessionTurnAttempts.turnId, token.runId),
          eq(sessionTurnAttempts.attemptEpoch, token.attemptEpoch),
        ),
      );
    if (!attempt || input.sessionId !== token.sessionId) throw new ConflictError("recovery boundary mismatch");
    const commitPosition = input.historyRevision - 1;
    if (commitPosition < 0) throw new Error("Runtime recovery boundary requires a committed Session state");
    // A later ModelRun may have consumed newer settings than the physical owner.
    const [modelSettings] = input.modelRunId
      ? await tx
          .select({ revision: sessionModelRuns.settingsRevision, reasoningEffort: sessionSettings.reasoningEffort })
          .from(sessionModelRuns)
          .innerJoin(
            sessionSettings,
            and(
              eq(sessionSettings.sessionId, sessionModelRuns.sessionId),
              eq(sessionSettings.revision, sessionModelRuns.settingsRevision),
            ),
          )
          .where(and(eq(sessionModelRuns.sessionId, token.sessionId), eq(sessionModelRuns.id, input.modelRunId)))
      : [];
    if (input.modelRunId && !modelSettings) throw new ConflictError("recovery boundary requires its recorded ModelRun");
    const value = {
      sessionId: token.sessionId,
      turnId: token.runId,
      attemptEpoch: token.attemptEpoch,
      modelRunId: input.modelRunId ?? null,
      commitPosition,
      historyRevision: BigInt(input.historyRevision),
      settingsRevision: modelSettings ? modelSettings.revision : attempt.settingsRevision,
      historyDigest: input.historyDigest,
      instructionDigest: input.instructionDigest,
      toolCatalogDigest: input.toolCatalogDigest,
      workspaceDigest: input.workspaceDigest,
      compactorVersion: input.compactorVersion,
      remoteBindingJson: input.remoteBinding,
      snapshot: modelSettings
        ? {
            ...input.snapshot,
            execution: { ...input.snapshot.execution, reasoningEffort: modelSettings.reasoningEffort ?? "none" },
          }
        : input.snapshot,
      createdAt: new Date(),
    };
    const [boundary] = await tx
      .insert(sessionTurnRecoveryBoundaries)
      .values(value)
      .onConflictDoUpdate({
        target: [sessionTurnRecoveryBoundaries.sessionId, sessionTurnRecoveryBoundaries.turnId],
        set: value,
      })
      .returning();
    if (!boundary) throw new Error("Turn recovery boundary was not persisted");
    return recoveryBoundary(boundary);
  });
}

export async function currentModelRunSettings(token: RunLeaseToken, revision?: number): Promise<ModelRunSettings> {
  const [row] = await getDb()
    .select({ attempt: sessionTurnAttempts, settings: sessionSettings })
    .from(sessionTurnAttempts)
    .innerJoin(sessions, eq(sessions.id, sessionTurnAttempts.sessionId))
    .innerJoin(
      sessionSettings,
      and(
        eq(sessionSettings.sessionId, sessionTurnAttempts.sessionId),
        eq(sessionSettings.revision, revision === undefined ? sessions.currentSettingsRevision : BigInt(revision)),
      ),
    )
    .where(
      and(
        eq(sessionTurnAttempts.sessionId, token.sessionId),
        eq(sessionTurnAttempts.turnId, token.runId),
        eq(sessionTurnAttempts.attemptEpoch, token.attemptEpoch),
      ),
    );
  if (!row) throw new NotFoundError("Turn attempt not found");
  return {
    sessionId: token.sessionId,
    turnId: token.runId,
    attemptEpoch: token.attemptEpoch,
    revision: row.settings.revision,
    providerId: row.settings.providerId,
    model: row.settings.model,
    reasoningEffort: (row.settings.reasoningEffort ?? "medium") as ModelRunSettings["reasoningEffort"],
    authorizationMode: row.settings.authorizationMode as ModelRunSettings["authorizationMode"],
  };
}
