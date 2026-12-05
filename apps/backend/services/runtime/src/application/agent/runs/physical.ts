import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  canonicalDigest,
  settleOwnedTurn,
  runtimeErrorInfo,
  normalizePersistedTurnPluginSnapshot,
  bootQueuedOwner,
  turnIdForDelivery,
  SessionRecovery,
  type RecoveryClaim,
  type RuntimeSessionCommit,
  RuntimeTurnAttemptOwnershipConflictError,
  SessionCommands,
  toPersistedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type ResolvedTurnPluginSnapshot,
  type RuntimeTurnAttemptOperation,
  sessionModelHistoryDigest,
  type SessionView,
  type UserPart,
} from "@repo/agent-runtime";
import { and, desc, eq, gt, inArray, isNull, lte, or, notExists, sql } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import {
  sessionCommits,
  sessionDeliveries,
  sessionChildSessions,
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
import { CONTEXT_COMPACTOR_VERSION, workspaceContentDigest } from "../context/model-context.js";
import { RUN_LEASE_MS } from "./lease-policy.js";

export { RUN_LEASE_MS } from "./lease-policy.js";

export type AgentRunOperation =
  | "submit-message"
  | "edit-message"
  | "regenerate-message"
  | "interaction-response"
  | "recovery";

export interface RunLeaseToken {
  readonly sessionId: string;
  readonly runId: string;
  readonly attemptEpoch: bigint;
}

export interface TurnRecoveryBoundary {
  runId: string;
  attemptEpoch: bigint;
  stepIndex: number;
  sessionId: string;
  historyRevision: number;
  settingsRevision: bigint;
  historyDigest: string;
  instructionDigest: string;
  toolCatalogDigest: string;
  workspaceDigest: string;
  compactorVersion: string;
  remoteBinding: string | null;
  snapshot: PersistedTurnRecoverySnapshot;
  provisional?: true;
}

export type CloudRecoveryClaim = RecoveryClaim<
  RunLeaseToken,
  {
    boundary: TurnRecoveryBoundary;
    modelRunSettings: ModelRunSettings;
  }
>;

export type RuntimeTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export interface ClaimedSessionTurn {
  readonly session: SessionRecord;
  readonly token: RunLeaseToken;
  readonly startedAt: string;
  readonly historyRevision: number;
  readonly settings: { readonly reasoningEffort: string; readonly authorizationMode: string };
  readonly modelRunSettings: ModelRunSettings;
  readonly workspaceGeneration: string;
  readonly duplicate: boolean;
  readonly streaming: boolean;
  readonly recoverySnapshot?: PersistedTurnRecoverySnapshot;
}

function stableId(prefix: string, ...values: string[]): string {
  return createHash("sha256")
    .update([prefix, ...values].join("\0"))
    .digest("hex")
    .slice(0, 32);
}

function attemptOperation(operation: AgentRunOperation): RuntimeTurnAttemptOperation {
  if (operation === "interaction-response") return "interaction-response";
  if (operation === "regenerate-message") return "regenerate";
  if (operation === "recovery") return "recovery";
  return "delivery";
}

async function nextWorkspaceGeneration(sessionId: string): Promise<string> {
  const rows = await getDb()
    .select({ workspaceGeneration: sessionTurnAttempts.workspaceGeneration })
    .from(sessionTurnAttempts)
    .where(eq(sessionTurnAttempts.sessionId, sessionId));
  return (
    rows.reduce((latest, row) => {
      const current = BigInt(row.workspaceGeneration);
      return current > latest ? current : latest;
    }, 0n) + 1n
  ).toString();
}

function activeTurn(view: SessionView) {
  const latest = view.session.latestTurnId;
  return latest === undefined ? undefined : view.turns[latest]?.status === "running" ? view.turns[latest] : undefined;
}

export async function claimSessionTurn(input: {
  readonly sessionId: string;
  readonly requestId: string;
  readonly expectedRevision: number;
  readonly operation: Exclude<AgentRunOperation, "interaction-response" | "recovery">;
  readonly principal: NonNullable<Parameters<typeof SessionCommands.admitTurn>[1]["delivery"]["principal"]>;
  readonly source: Parameters<typeof SessionCommands.admitTurn>[1]["delivery"]["source"];
  readonly messageId?: string;
  readonly parts?: readonly UserPart[];
  readonly recoverySnapshot: PersistedTurnRecoverySnapshot;
}): Promise<ClaimedSessionTurn> {
  const session = await getSessionRecord(input.sessionId);
  const deliveryId = stableId("delivery", input.sessionId, input.requestId);
  const runId = turnIdForDelivery(input.sessionId, deliveryId);
  const requestDigest = canonicalDigest({
    operation: input.operation,
    messageId: input.messageId ?? null,
    parts: input.parts ?? [],
    principal: input.principal,
    source: input.source,
    activeSkillName: input.recoverySnapshot.execution.activeSkillName,
    clientCapabilities: input.recoverySnapshot.execution.clientCapabilities ?? null,
  });
  const stored = runtimeSession(input.sessionId);
  const loaded = await stored.load();
  const existing = loaded.view.turns[runId];
  if (existing !== undefined) {
    if (loaded.view.deliveries[deliveryId]?.requestDigest !== requestDigest) {
      throw new ConflictError("request id was reused with different input", "request_id_conflict");
    }
    const [attempt] = await getDb()
      .select()
      .from(sessionTurnAttempts)
      .where(and(eq(sessionTurnAttempts.sessionId, input.sessionId), eq(sessionTurnAttempts.turnId, runId)))
      .orderBy(desc(sessionTurnAttempts.attemptEpoch))
      .limit(1);
    if (!attempt) throw new Error(`Session Turn ${runId} has no physical attempt`);
    return {
      session,
      token: { sessionId: input.sessionId, runId, attemptEpoch: attempt.attemptEpoch },
      startedAt: attempt.startedAt.toISOString(),
      historyRevision: Number(attempt.historyRevision),
      settings: { reasoningEffort: session.reasoningEffort, authorizationMode: session.authorizationMode },
      modelRunSettings: modelRunSettings(session, runId, attempt.attemptEpoch),
      workspaceGeneration: attempt.workspaceGeneration,
      duplicate: true,
      streaming: existing.status === "running",
      recoverySnapshot: attempt.recoverySnapshotJson as PersistedTurnRecoverySnapshot | undefined,
    };
  }
  if (loaded.position !== input.expectedRevision) {
    throw new ConflictError("session history revision is stale", "history_revision_conflict", {
      expected_revision: input.expectedRevision,
      current_revision: loaded.position,
    });
  }
  const attemptEpoch = 1n;
  const startedAt = new Date().toISOString();
  const workspaceGeneration = await nextWorkspaceGeneration(input.sessionId);
  const targetTurn = input.messageId ? loaded.view.turns[input.messageId] : undefined;
  if (input.operation !== "submit-message" && !targetTurn) {
    throw new NotFoundError("target message does not identify a Session Turn");
  }
  const parts = input.parts ?? [];
  try {
    await stored.startTurnAttempt(
      { at: startedAt, commitId: `${runId}:admitted` },
      {
        turnId: runId,
        attemptEpoch: Number(attemptEpoch),
        operation: attemptOperation(input.operation),
        ownerToken: randomUUID(),
        historyRevision: loaded.position,
        settingsRevision: Number(session.currentSettingsRevision),
        nextSettingsRevision: Number(session.currentSettingsRevision),
        workspaceGeneration,
        recoverySnapshot: input.recoverySnapshot,
        status: "running",
        startedAt,
      },
      (view) => {
        if (view.turns[runId] !== undefined) {
          if (view.deliveries[deliveryId]?.requestDigest !== requestDigest) {
            throw new ConflictError("request id was reused with different input", "request_id_conflict");
          }
          return { replayOf: runId };
        }
        if (activeTurn(view) !== undefined)
          throw new ConflictError("this session already has an active run", "active_run_exists");
        if (input.operation === "submit-message") {
          return SessionCommands.admitTurn(view, {
            turnId: runId,
            delivery: {
              deliveryId,
              requestDigest,
              parts,
              principal: input.principal,
              source: input.source,
            },
          });
        }
        if (input.operation === "regenerate-message") {
          return SessionCommands.admitTurn(view, {
            turnId: runId,
            follows: targetTurn?.follows ?? null,
            delivery: {
              deliveryId,
              requestDigest,
              parts:
                targetTurn && "deliveryId" in targetTurn.cause
                  ? (view.deliveries[targetTurn.cause.deliveryId]?.parts ?? [])
                  : [],
              principal: input.principal,
              source: { control: `regenerate:${targetTurn?.turnId ?? input.messageId}` },
            },
          });
        }
        return SessionCommands.admitTurn(view, {
          turnId: runId,
          follows: targetTurn?.follows ?? null,
          delivery: {
            deliveryId,
            requestDigest,
            parts,
            principal: input.principal,
            source: input.source,
          },
        });
      },
    );
  } catch (error) {
    if (error instanceof ConflictError) throw error;
    if (error && typeof error === "object" && "code" in error && error.code === "23505") {
      throw new ConflictError("this session already has an active run", "active_run_exists", {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }
  const token = { sessionId: input.sessionId, runId, attemptEpoch };
  return {
    session,
    token,
    startedAt,
    historyRevision: loaded.position,
    settings: { reasoningEffort: session.reasoningEffort, authorizationMode: session.authorizationMode },
    modelRunSettings: modelRunSettings(session, runId, attemptEpoch),
    workspaceGeneration,
    duplicate: false,
    streaming: true,
    recoverySnapshot: input.recoverySnapshot,
  };
}

/** Atomically bind the oldest queued Delivery to a fresh logical Turn and
 * physical owner. The shared Kernel chooses the Delivery; Cloud only installs
 * the fenced attempt required to execute that decision. */
export async function bootCloudTurn(
  sessionId: string,
  recoverySnapshot?: PersistedTurnRecoverySnapshot,
): Promise<ClaimedSessionTurn | null> {
  const session = await getSessionRecord(sessionId);
  const snapshot =
    recoverySnapshot ??
    ({
      schemaVersion: 1,
      execution: {
        operation: "delivery",
        reasoningEffort: session.reasoningEffort,
        authorizationMode: session.authorizationMode as PersistedTurnRecoverySnapshot["execution"]["authorizationMode"],
        pluginActivations: [],
        contextSourceDigest: canonicalDigest({ client: null, media: [], memories: [], plugins: [], skills: [] }),
        skills: [],
        activeSkillName: null,
        instructions: null,
        providerBinding: {
          id: session.providerId,
          model: session.model,
          supportsImageInput: true,
        },
      },
    } satisfies PersistedTurnRecoverySnapshot);
  const claimed = await bootQueuedOwner(runtimeSession(sessionId), async () => ({
    ownerToken: randomUUID(),
    settingsRevision: Number(session.currentSettingsRevision),
    workspaceGeneration: await nextWorkspaceGeneration(sessionId),
    recoverySnapshot: snapshot,
  }));
  if (!claimed) return null;
  const { attempt } = claimed;
  const token = { sessionId, runId: attempt.turnId, attemptEpoch: BigInt(attempt.attemptEpoch) };
  return {
    session,
    token,
    startedAt: attempt.startedAt,
    historyRevision: attempt.historyRevision,
    settings: { reasoningEffort: session.reasoningEffort, authorizationMode: session.authorizationMode },
    modelRunSettings: modelRunSettings(session, token.runId, token.attemptEpoch),
    workspaceGeneration: attempt.workspaceGeneration,
    duplicate: false,
    streaming: true,
    recoverySnapshot: snapshot,
  };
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

async function requireOwnedAttempt(tx: RuntimeTransaction, token: RunLeaseToken, allowTerminal = false) {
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
  if (!attempt) throw new ConflictError("agent run ownership was lost", "run_lease_lost");
  if (allowTerminal && ["waiting", "completed", "failed", "cancelled", "interrupted"].includes(attempt.status)) {
    return attempt;
  }
  const [lease] = await tx
    .select()
    .from(sessionTurnLeases)
    .where(
      and(
        eq(sessionTurnLeases.sessionId, token.sessionId),
        eq(sessionTurnLeases.turnId, token.runId),
        eq(sessionTurnLeases.attemptEpoch, token.attemptEpoch),
        gt(sessionTurnLeases.expiresAt, new Date()),
      ),
    )
    .for("update");
  if (!lease || !["preparing", "running", "cancelling"].includes(attempt.status)) {
    throw new ConflictError("agent run ownership was lost", "run_lease_lost");
  }
  return attempt;
}

export function withRunLease<T>(token: RunLeaseToken, operation: (tx: RuntimeTransaction) => Promise<T>): Promise<T> {
  return getDb().transaction(async (tx) => {
    await requireOwnedAttempt(tx, token);
    return operation(tx);
  });
}

export async function assertRunLease(token: RunLeaseToken): Promise<void> {
  await withRunLease(token, async () => undefined);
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
export async function parkTurnAttempt(
  token: RunLeaseToken,
  binding: Pick<TurnRecoveryBoundary, "historyRevision" | "historyDigest" | "workspaceDigest">,
): Promise<void> {
  await withRunLease(token, async (tx) => {
    const [previous] = await tx
      .select()
      .from(sessionTurnRecoveryBoundaries)
      .where(
        and(
          eq(sessionTurnRecoveryBoundaries.sessionId, token.sessionId),
          eq(sessionTurnRecoveryBoundaries.turnId, token.runId),
          eq(sessionTurnRecoveryBoundaries.attemptEpoch, token.attemptEpoch),
        ),
      )
      .orderBy(desc(sessionTurnRecoveryBoundaries.boundaryOrdinal))
      .limit(1);
    if (!previous) throw new Error("Cannot park a Turn without its recovery settings");
    await tx.insert(sessionTurnRecoveryBoundaries).values({
      ...previous,
      boundaryOrdinal: previous.boundaryOrdinal + 1,
      modelRunId: null,
      historyRevision: BigInt(binding.historyRevision),
      commitPosition: binding.historyRevision - 1,
      historyDigest: binding.historyDigest,
      workspaceDigest: binding.workspaceDigest,
      createdAt: new Date(),
    });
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
          inArray(sessionTurnAttempts.status, ["preparing", "running", "cancelling"]),
        ),
      )
      .returning({ turnId: sessionTurnAttempts.turnId });
    if (updated.length !== 1) throw new ConflictError("agent run ownership was lost", "run_lease_lost");
  });
}

export async function requestAgentRunCancellation(sessionId: string, runId: string): Promise<void> {
  await getDb()
    .update(sessionTurnAttempts)
    .set({ status: "cancelling" })
    .where(
      and(
        eq(sessionTurnAttempts.sessionId, sessionId),
        eq(sessionTurnAttempts.turnId, runId),
        inArray(sessionTurnAttempts.status, ["preparing", "running"]),
      ),
    );
}

export async function cancelWaitingAgentRun(
  sessionId: string,
  runId: string,
): Promise<"cancelled" | "active" | "terminal" | "missing"> {
  for (;;) {
    const run = await getAgentRunById(runId, sessionId);
    if (!run) return "missing";
    if (["preparing", "running", "cancelling"].includes(run.status)) return "active";
    if (run.status !== "waiting") return "terminal";
    const token = { sessionId, runId, attemptEpoch: run.attemptEpoch };
    try {
      await settleSessionTurnAttempt(token, { status: "cancelled", reason: "user-cancelled-while-waiting" });
      await releaseRunLease(token);
      return "cancelled";
    } catch (error) {
      if (!(error instanceof RuntimeTurnAttemptOwnershipConflictError)) throw error;
    }
  }
}

/** Sessions left between a completed Turn and the claim of its queued successor. Delegated inboxes are driven by the parent. */
export async function listQueuedSessions() {
  const db = getDb();
  return db
    .selectDistinct({ id: sessionDeliveries.sessionId })
    .from(sessionDeliveries)
    .innerJoin(sessions, eq(sessions.id, sessionDeliveries.sessionId))
    .where(
      and(
        eq(sessionDeliveries.status, "admitted"),
        sql`(${sessionDeliveries.sourceJson} ->> 'taskId') IS NULL`,
        sql`(${sessionDeliveries.sourceJson} ->> 'turnInput') IS DISTINCT FROM 'follow-up'`,
        eq(sessions.status, "open"),
        notExists(
          db
            .select({ id: sessionTurns.id })
            .from(sessionTurns)
            .where(and(eq(sessionTurns.sessionId, sessions.id), eq(sessionTurns.status, "running"))),
        ),
        notExists(
          db
            .select({ id: sessionChildSessions.id })
            .from(sessionChildSessions)
            .where(eq(sessionChildSessions.id, sessions.id)),
        ),
      ),
    );
}

export async function listOrphanedRuns(now = new Date()): Promise<Array<{ id: string; sessionId: string }>> {
  return getDb()
    .select({ id: sessionTurns.id, sessionId: sessionTurns.sessionId })
    .from(sessionTurns)
    .leftJoin(
      sessionTurnLeases,
      and(eq(sessionTurnLeases.sessionId, sessionTurns.sessionId), eq(sessionTurnLeases.turnId, sessionTurns.id)),
    )
    .where(
      and(
        eq(sessionTurns.status, "running"),
        or(isNull(sessionTurnLeases.turnId), lte(sessionTurnLeases.expiresAt, now)),
      ),
    );
}

/** Fence an orphaned physical writer. A committed recovery boundary creates a
 * replacement attempt even when an Effect is unresolved: the replacement
 * re-enters SessionCommands and reconciles the claim before doing new work. */
export async function claimCloudTurnRecovery(runId: string, now = new Date()): Promise<CloudRecoveryClaim | null> {
  return getDb().transaction(async (tx) => {
    // Serialize with journal writers before touching the Turn, lease or attempt.
    const [owner] = await tx
      .select({ id: sessions.id, currentSettingsRevision: sessions.currentSettingsRevision })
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
    if (lease && lease.expiresAt > now) return null;
    const [attempt] = await tx
      .select()
      .from(sessionTurnAttempts)
      .where(and(eq(sessionTurnAttempts.sessionId, turn.sessionId), eq(sessionTurnAttempts.turnId, runId)))
      .orderBy(desc(sessionTurnAttempts.attemptEpoch))
      .limit(1)
      .for("update");
    if (!attempt) throw new Error(`Session Turn ${runId} has no physical attempt`);

    const [boundary] = await tx
      .select()
      .from(sessionTurnRecoveryBoundaries)
      .where(
        and(
          eq(sessionTurnRecoveryBoundaries.sessionId, turn.sessionId),
          eq(sessionTurnRecoveryBoundaries.turnId, runId),
          eq(sessionTurnRecoveryBoundaries.attemptEpoch, attempt.attemptEpoch),
        ),
      )
      .orderBy(desc(sessionTurnRecoveryBoundaries.boundaryOrdinal))
      .limit(1);
    if (lease) {
      await tx
        .delete(sessionTurnLeases)
        .where(and(eq(sessionTurnLeases.sessionId, turn.sessionId), eq(sessionTurnLeases.turnId, runId)));
    }
    const rows =
      attempt.status === "waiting" || !boundary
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
        )
      : undefined;
    const provisional =
      !boundary && attempt.recoverySnapshotJson && view
        ? ({
            runId,
            attemptEpoch: attempt.attemptEpoch,
            stepIndex: -1,
            sessionId: turn.sessionId,
            historyRevision: view.position,
            settingsRevision: attempt.settingsRevision,
            historyDigest: sessionModelHistoryDigest(view),
            instructionDigest: "",
            toolCatalogDigest: "",
            workspaceDigest: attempt.workspaceGeneration,
            compactorVersion: CONTEXT_COMPACTOR_VERSION,
            remoteBinding: null,
            snapshot: attempt.recoverySnapshotJson as PersistedTurnRecoverySnapshot,
            provisional: true,
          } satisfies TurnRecoveryBoundary)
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
    const attemptEpoch = attempt.attemptEpoch + 1n;
    const workspaceGeneration = (BigInt(attempt.workspaceGeneration) + 1n).toString();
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
      ownerToken: randomUUID(),
      historyRevision: BigInt(recovery.boundary.historyRevision),
      settingsRevision: recovery.boundary.settingsRevision,
      nextSettingsRevision: owner.currentSettingsRevision,
      workspaceGeneration,
      recoverySnapshotJson: recovery.boundary.snapshot,
      status: "running",
      startedAt: now,
    });
    const [copied] = boundary
      ? await tx
          .insert(sessionTurnRecoveryBoundaries)
          .values({
            ...boundary,
            attemptEpoch,
            boundaryOrdinal: -1,
            createdAt: now,
          })
          .returning()
      : [];
    if (boundary && !copied) throw new Error("recovery boundary could not be copied");
    await tx.insert(sessionTurnLeases).values({
      sessionId: turn.sessionId,
      turnId: runId,
      attemptEpoch,
      heartbeatAt: now,
      expiresAt: new Date(now.getTime() + RUN_LEASE_MS),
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
      boundary: copied
        ? recoveryBoundary(copied)
        : { ...recovery.boundary, attemptEpoch, stepIndex: -1, provisional: true },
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
  const pending = await getDb()
    .select({ attemptEpoch: sessionTurnSandboxExecutions.attemptEpoch })
    .from(sessionTurnSandboxExecutions)
    .where(
      and(
        eq(sessionTurnSandboxExecutions.sessionId, recovery.token.sessionId),
        eq(sessionTurnSandboxExecutions.turnId, recovery.token.runId),
        inArray(sessionTurnSandboxExecutions.state, ["restoring", "active", "finalizing", "releasing"]),
      ),
    );
  if (pending.some(({ attemptEpoch }) => attemptEpoch < recovery.token.attemptEpoch)) {
    throw new Error("previous workspace finalization is not terminal");
  }
  const workspaceDigest = await workspaceContentDigest(recovery.token.sessionId);
  await getDb()
    .update(sessionTurnRecoveryBoundaries)
    .set({ workspaceDigest })
    .where(
      and(
        eq(sessionTurnRecoveryBoundaries.sessionId, recovery.token.sessionId),
        eq(sessionTurnRecoveryBoundaries.turnId, recovery.token.runId),
        eq(sessionTurnRecoveryBoundaries.attemptEpoch, recovery.token.attemptEpoch),
        eq(sessionTurnRecoveryBoundaries.boundaryOrdinal, -1),
      ),
    );
  return { ...recovery, boundary: { ...recovery.boundary, workspaceDigest } };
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

/** Load the attempt installed atomically with an Interaction response. The
 * response request may be replayed by another HTTP worker, so this is a pure
 * persisted-owner lookup and never creates another attempt. */
export async function loadClaimedTurnRecovery(
  token: RunLeaseToken,
): Promise<Extract<CloudRecoveryClaim, { state: "claimed" }>> {
  await assertRunLease(token);
  const [boundary] = await getDb()
    .select()
    .from(sessionTurnRecoveryBoundaries)
    .where(
      and(
        eq(sessionTurnRecoveryBoundaries.sessionId, token.sessionId),
        eq(sessionTurnRecoveryBoundaries.turnId, token.runId),
        eq(sessionTurnRecoveryBoundaries.attemptEpoch, token.attemptEpoch),
      ),
    )
    .orderBy(desc(sessionTurnRecoveryBoundaries.boundaryOrdinal))
    .limit(1);
  if (!boundary) throw new Error("Interaction response attempt has no recovery boundary");
  return {
    state: "claimed",
    token,
    boundary: recoveryBoundary(boundary),
    modelRunSettings: await currentModelRunSettings(token),
  };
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
    workspaceGeneration: attempt?.workspaceGeneration ?? "0",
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
      .orderBy(sessionTurnPluginSnapshots.attemptEpoch)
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
      catalogRevision: canonicalDigest(snapshot.plugins),
      snapshot,
      createdAt: new Date(),
    };
    const inserted = await tx
      .insert(sessionTurnPluginSnapshots)
      .values(value)
      .onConflictDoNothing()
      .returning({ turnId: sessionTurnPluginSnapshots.turnId });
    if (inserted.length > 0) return snapshot;
    const [existing] = await tx
      .select({ snapshot: sessionTurnPluginSnapshots.snapshot })
      .from(sessionTurnPluginSnapshots)
      .where(
        and(
          eq(sessionTurnPluginSnapshots.sessionId, token.sessionId),
          eq(sessionTurnPluginSnapshots.turnId, token.runId),
          eq(sessionTurnPluginSnapshots.attemptEpoch, token.attemptEpoch),
        ),
      );
    if (!existing) throw new Error("Turn plugin snapshot could not be persisted");
    const current = normalizePersistedTurnPluginSnapshot(existing.snapshot);
    if (!isDeepStrictEqual(current, snapshot)) throw new Error("Turn plugin snapshot is immutable");
    return current;
  });
}

function recoveryBoundary(row: typeof sessionTurnRecoveryBoundaries.$inferSelect): TurnRecoveryBoundary {
  return {
    runId: row.turnId,
    attemptEpoch: row.attemptEpoch,
    stepIndex: row.boundaryOrdinal,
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
    .orderBy(desc(sessionTurnRecoveryBoundaries.attemptEpoch), desc(sessionTurnRecoveryBoundaries.boundaryOrdinal))
    .limit(1);
  if (!row) throw new Error(`Session Turn ${turnId} has no recovery boundary`);
  return recoveryBoundary(row);
}

export async function persistTurnRecoveryBoundary(
  token: RunLeaseToken,
  input: Omit<TurnRecoveryBoundary, "runId" | "attemptEpoch" | "settingsRevision" | "stepIndex"> & {
    stepIndex?: number;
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
      boundaryOrdinal: input.stepIndex ?? -1,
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
    const [boundary] = await tx.insert(sessionTurnRecoveryBoundaries).values(value).returning();
    if (!boundary) throw new Error("Turn recovery boundary was not persisted");
    return recoveryBoundary(boundary);
  });
}

export async function currentModelRunSettings(token: RunLeaseToken, revision?: number): Promise<ModelRunSettings> {
  const [row] = await getDb()
    .select({ attempt: sessionTurnAttempts, settings: sessionSettings })
    .from(sessionTurnAttempts)
    .innerJoin(
      sessionSettings,
      and(
        eq(sessionSettings.sessionId, sessionTurnAttempts.sessionId),
        eq(
          sessionSettings.revision,
          revision === undefined ? sessionTurnAttempts.nextSettingsRevision : BigInt(revision),
        ),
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
