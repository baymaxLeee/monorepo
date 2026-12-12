import { and, desc, eq, inArray, isNull, lte, ne, not, or, sql } from "drizzle-orm";

import type { SandboxSession } from "#runtime/transport";

import { sandboxClient } from "../../../infrastructure/clients/sandbox.js";
import type { SandboxAttemptScope, SandboxScope } from "../../../infrastructure/clients/sandbox.js";
import { logger } from "../../../infrastructure/observability/logger.js";
import { getDb, getSql } from "../../../infrastructure/persistence/index.js";
import { sessionTurnLeases, sessionTurnSandboxExecutions } from "../../../infrastructure/persistence/schema.js";
import {
  isMissingSandboxResourceError,
  persistCloudWorkspace,
  type WorkspaceFinalizationSummary,
  workspaceFinalizationIsObsolete,
} from "../../cloud-workspace.js";
import { delegationRootSessionId } from "./delegation.js";
import { requireOwnedAttempt, withRunLease } from "./ownership.js";

export interface SandboxTerminalRecord {
  outcome: "retained" | "destroyed" | "resource_missing" | "superseded";
  finalization?: WorkspaceFinalizationSummary;
}

export interface SandboxExecutionLifecycle {
  restoring(scope: SandboxAttemptScope): Promise<SandboxScope>;
  active(scope: SandboxScope, session: SandboxSession): Promise<void>;
  finalizing(scope: SandboxScope): Promise<"detached" | "finalizing">;
  finalizationFailed(scope: SandboxScope, error: unknown): Promise<void>;
  releasing(scope: SandboxScope, error?: unknown): Promise<void>;
  released(scope: SandboxScope, terminal: SandboxTerminalRecord): Promise<void>;
}

function errorMessage(error: unknown): string | null {
  if (error == null) return null;
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

export const sandboxExecutionLifecycle: SandboxExecutionLifecycle = {
  async restoring(scope) {
    const rootSessionId = await delegationRootSessionId(scope.session_id);
    return getDb().transaction(async (tx) => {
      await requireOwnedAttempt(tx, {
        sessionId: scope.session_id,
        runId: scope.run_id,
        attemptEpoch: BigInt(scope.attempt_epoch),
      });
      const [row] = await tx
        .select({ generation: sql<string>`coalesce(max(${sessionTurnSandboxExecutions.workspaceGeneration}),0)+1` })
        .from(sessionTurnSandboxExecutions)
        .where(eq(sessionTurnSandboxExecutions.sessionId, scope.session_id));
      const workspaceGeneration = BigInt(row!.generation);
      let environment: SandboxScope["environment"];
      if (rootSessionId !== scope.session_id) {
        const [execution] = await tx
          .select({
            turnId: sessionTurnSandboxExecutions.turnId,
            attemptEpoch: sessionTurnSandboxExecutions.attemptEpoch,
            workspaceGeneration: sessionTurnSandboxExecutions.workspaceGeneration,
          })
          .from(sessionTurnSandboxExecutions)
          .where(
            and(
              eq(sessionTurnSandboxExecutions.sessionId, rootSessionId),
              inArray(sessionTurnSandboxExecutions.state, ["active", "detaching", "detached"]),
              sql`EXISTS(SELECT 1 FROM session_child_sessions edge
                JOIN session_tasks task ON task.session_id=edge.session_id AND task.id=edge.owner_id
                WHERE edge.id=${scope.session_id} AND edge.owner_type='task' AND task.status='running')`,
            ),
          )
          .orderBy(desc(sessionTurnSandboxExecutions.workspaceGeneration))
          .limit(1)
          .for("share", { of: sessionTurnSandboxExecutions });
        if (!execution) throw new Error("Delegated workspace has no active environment owner");
        environment = {
          session_id: rootSessionId,
          run_id: execution.turnId,
          attempt_epoch: execution.attemptEpoch.toString(),
          workspace_generation: execution.workspaceGeneration.toString(),
        };
      }
      const boundScope: SandboxScope = {
        ...scope,
        ...(environment && { environment }),
        workspace_generation: workspaceGeneration.toString(),
      };
      const now = new Date();
      await tx.insert(sessionTurnSandboxExecutions).values({
        turnId: scope.run_id,
        attemptEpoch: BigInt(scope.attempt_epoch),
        workspaceGeneration,
        environment,
        sessionId: scope.session_id,
        state: "restoring",
        createdAt: now,
        updatedAt: now,
      });
      return boundScope;
    });
  },
  async active(scope, session) {
    await withRunLease(
      { sessionId: scope.session_id, runId: scope.run_id, attemptEpoch: BigInt(scope.attempt_epoch) },
      async (tx) => {
        const [row] = await tx
          .update(sessionTurnSandboxExecutions)
          .set({
            state: "active",
            sandboxId: session.id,
            expiresAt: new Date(session.expires_at),
            lastError: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(sessionTurnSandboxExecutions.sessionId, scope.session_id),
              eq(sessionTurnSandboxExecutions.turnId, scope.run_id),
              eq(sessionTurnSandboxExecutions.attemptEpoch, BigInt(scope.attempt_epoch)),
              eq(sessionTurnSandboxExecutions.state, "restoring"),
            ),
          )
          .returning({ runId: sessionTurnSandboxExecutions.turnId });
        if (!row) throw new Error("sandbox execution did not transition from restoring to active");
      },
    );
  },
  async finalizing(scope) {
    const [row] = await getDb()
      .update(sessionTurnSandboxExecutions)
      .set({ state: sandboxExecutionReconciliationState, lastError: null, updatedAt: new Date() })
      .where(
        and(
          executionIdentity(scope),
          eq(sessionTurnSandboxExecutions.state, "active"),
          sql`EXISTS(SELECT 1 FROM session_turn_leases WHERE session_id=${scope.session_id}
          AND turn_id=${scope.run_id} AND attempt_epoch=${scope.attempt_epoch} AND expires_at>clock_timestamp())`,
        ),
      )
      .returning({ state: sessionTurnSandboxExecutions.state, sandboxId: sessionTurnSandboxExecutions.sandboxId });
    if (!row || !row.sandboxId) throw new Error("sandbox execution no longer owns the workspace");
    if (row.state === "detaching") {
      await detachWorkspaceOwner(scope, row.sandboxId);
      return "detached";
    }
    return "finalizing";
  },
  async finalizationFailed(scope, error) {
    await getDb()
      .update(sessionTurnSandboxExecutions)
      .set({ lastError: errorMessage(error), updatedAt: new Date() })
      .where(
        and(
          eq(sessionTurnSandboxExecutions.sessionId, scope.session_id),
          eq(sessionTurnSandboxExecutions.turnId, scope.run_id),
          eq(sessionTurnSandboxExecutions.attemptEpoch, BigInt(scope.attempt_epoch)),
          inArray(sessionTurnSandboxExecutions.state, ["detaching", "finalizing"]),
        ),
      );
  },
  async releasing(scope, error) {
    const [row] = await getDb()
      .update(sessionTurnSandboxExecutions)
      .set({ state: "releasing", lastError: errorMessage(error), updatedAt: new Date() })
      .where(
        and(
          eq(sessionTurnSandboxExecutions.sessionId, scope.session_id),
          eq(sessionTurnSandboxExecutions.turnId, scope.run_id),
          eq(sessionTurnSandboxExecutions.attemptEpoch, BigInt(scope.attempt_epoch)),
          inArray(sessionTurnSandboxExecutions.state, ["restoring", "active", "releasing"]),
        ),
      )
      .returning({ runId: sessionTurnSandboxExecutions.turnId });
    if (!row) throw new Error("sandbox execution is not registered for release");
  },
  async released(scope, terminal) {
    const now = new Date();
    const [row] = await getDb()
      .update(sessionTurnSandboxExecutions)
      .set({
        state: "released",
        terminalOutcome: terminal.outcome,
        finalizationSummary: terminal.finalization ?? null,
        finalizedAt: terminal.finalization ? now : null,
        releasedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(sessionTurnSandboxExecutions.sessionId, scope.session_id),
          eq(sessionTurnSandboxExecutions.turnId, scope.run_id),
          eq(sessionTurnSandboxExecutions.attemptEpoch, BigInt(scope.attempt_epoch)),
          inArray(sessionTurnSandboxExecutions.state, ["detaching", "finalizing", "releasing"]),
        ),
      )
      .returning({ runId: sessionTurnSandboxExecutions.turnId });
    if (!row) throw new Error("sandbox execution is not registered for terminal release");
  },
};

export interface ReleasingSandboxExecution {
  scope: SandboxScope;
  sandboxId: string | null;
  state: string;
}

export interface SandboxExecutionReconcilerDependencies {
  list(): Promise<ReleasingSandboxExecution[]>;
  detach(scope: SandboxScope, sandboxId: string): Promise<void>;
  finalize(scope: SandboxScope, sandboxId: string): Promise<WorkspaceFinalizationSummary>;
  retain(scope: SandboxScope, sandboxId: string): Promise<void>;
  releasing(scope: SandboxScope, error?: unknown): Promise<void>;
  destroy(scope: SandboxScope): Promise<void>;
  released(scope: SandboxScope, terminal: SandboxTerminalRecord): Promise<void>;
  failed(scope: SandboxScope, error: unknown): Promise<void>;
}

function executionIdentity(scope: SandboxScope) {
  return and(
    eq(sessionTurnSandboxExecutions.sessionId, scope.session_id),
    eq(sessionTurnSandboxExecutions.turnId, scope.run_id),
    eq(sessionTurnSandboxExecutions.attemptEpoch, BigInt(scope.attempt_epoch)),
    eq(sessionTurnSandboxExecutions.workspaceGeneration, BigInt(scope.workspace_generation)),
  );
}

// A task owns membership from admission, before its first guest operation.
// After settlement the member still owns its processes until release. Both
// facts come from the existing journals, including across a host restart.
const hasWorkspaceMembers = sql`EXISTS (
  WITH RECURSIVE tree(id) AS (
    SELECT session_turn_sandbox_executions.session_id
    UNION
    SELECT edge.id FROM session_child_sessions edge JOIN tree ON tree.id=edge.session_id WHERE edge.owner_type='task'
  )
  SELECT 1 FROM session_tasks t JOIN tree ON tree.id=t.session_id WHERE t.kind='agent' AND t.status='running'
  UNION ALL
  SELECT 1 FROM session_turn_sandbox_executions AS member
    WHERE member.state<>'released' AND member.environment->>'session_id'=session_turn_sandbox_executions.session_id
      AND member.environment->>'workspace_generation'=session_turn_sandbox_executions.workspace_generation::text
)`;

export const sandboxExecutionReconciliationState = sql`CASE
 WHEN ${sessionTurnSandboxExecutions.environment} IS NOT NULL OR ${sessionTurnSandboxExecutions.sandboxId} IS NULL THEN 'releasing'
 WHEN ${sessionTurnSandboxExecutions.state} IN ('active','detaching') AND ${hasWorkspaceMembers} THEN 'detaching'
 WHEN ${sessionTurnSandboxExecutions.state} IN ('active','detaching','detached','finalizing') THEN 'finalizing'
 ELSE 'releasing' END`;

async function detachWorkspaceOwner(scope: SandboxScope, sandboxId: string) {
  const receipt = await sandboxClient().terminateAllProcesses(sandboxId, scope);
  if (!receipt.terminated) throw new Error("guest did not confirm process shutdown");
  const [row] = await getDb()
    .update(sessionTurnSandboxExecutions)
    .set({ state: "detached", lastError: null, updatedAt: new Date() })
    .where(and(executionIdentity(scope), eq(sessionTurnSandboxExecutions.state, "detaching")))
    .returning({ id: sessionTurnSandboxExecutions.turnId });
  if (!row) throw new Error("workspace owner was replaced during shutdown");
}

const reconcilerDefaults: SandboxExecutionReconcilerDependencies = {
  detach: detachWorkspaceOwner,
  async list() {
    const rows = await getDb().transaction(async (tx) => {
      const candidates = await tx
        .select({ execution: sessionTurnSandboxExecutions })
        .from(sessionTurnSandboxExecutions)
        .leftJoin(
          sessionTurnLeases,
          and(
            eq(sessionTurnLeases.sessionId, sessionTurnSandboxExecutions.sessionId),
            eq(sessionTurnLeases.turnId, sessionTurnSandboxExecutions.turnId),
            eq(sessionTurnLeases.attemptEpoch, sessionTurnSandboxExecutions.attemptEpoch),
          ),
        )
        .where(
          and(
            ne(sessionTurnSandboxExecutions.state, "released"),
            or(ne(sessionTurnSandboxExecutions.state, "detached"), not(hasWorkspaceMembers)),
            or(isNull(sessionTurnLeases.turnId), lte(sessionTurnLeases.expiresAt, sql`clock_timestamp()`)),
          ),
        )
        .orderBy(sessionTurnSandboxExecutions.updatedAt)
        .limit(100)
        .for("update", { of: sessionTurnSandboxExecutions });
      const claimed = [];
      for (const { execution } of candidates) {
        const [row] = await tx
          .update(sessionTurnSandboxExecutions)
          .set({
            state: sandboxExecutionReconciliationState,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(sessionTurnSandboxExecutions.sessionId, execution.sessionId),
              eq(sessionTurnSandboxExecutions.turnId, execution.turnId),
              eq(sessionTurnSandboxExecutions.attemptEpoch, execution.attemptEpoch),
            ),
          )
          .returning();
        if (row) claimed.push(row);
      }
      return claimed;
    });
    return rows.map((row) => ({
      scope: {
        session_id: row.sessionId,
        run_id: row.turnId,
        attempt_epoch: row.attemptEpoch.toString(),
        workspace_generation: row.workspaceGeneration.toString(),
        ...(row.environment && { environment: row.environment }),
      },
      sandboxId: row.sandboxId,
      state: row.state,
    }));
  },
  async finalize(scope, sandboxId) {
    return persistCloudWorkspace(
      {
        sessionId: scope.session_id,
        runId: scope.run_id,
        attemptEpoch: scope.attempt_epoch,
        workspaceGeneration: scope.workspace_generation,
      },
      sandboxId,
    );
  },
  async retain(scope, sandboxId) {
    await sandboxClient().retain(sandboxId, scope);
  },
  releasing: sandboxExecutionLifecycle.releasing,
  async destroy(scope) {
    await sandboxClient().destroy(scope);
  },
  released: sandboxExecutionLifecycle.released,
  async failed(scope, error) {
    await getDb()
      .update(sessionTurnSandboxExecutions)
      .set({ lastError: errorMessage(error), updatedAt: new Date() })
      .where(
        and(
          eq(sessionTurnSandboxExecutions.sessionId, scope.session_id),
          eq(sessionTurnSandboxExecutions.turnId, scope.run_id),
          eq(sessionTurnSandboxExecutions.attemptEpoch, BigInt(scope.attempt_epoch)),
          inArray(sessionTurnSandboxExecutions.state, ["releasing", "detaching", "finalizing"]),
        ),
      );
  },
};

export async function reconcileSandboxExecutions(
  deps: SandboxExecutionReconcilerDependencies = reconcilerDefaults,
): Promise<void> {
  // Use the same session advisory lock convention as cancelled task cleanup.
  // Row locks end before remote I/O. Hold no database transaction while waiting.
  const connection = await getSql().reserve();
  try {
    const [lease] =
      await connection`SELECT pg_try_advisory_lock(hashtextextended('runtime.sandbox.cleanup', 0)) AS acquired`;
    if (!lease?.acquired) return;
    try {
      await reconcileUnownedSandboxes(deps);
    } finally {
      await connection`SELECT pg_advisory_unlock(hashtextextended('runtime.sandbox.cleanup', 0))`;
    }
  } finally {
    connection.release();
  }
}

export async function reconcileUnownedSandboxes(deps: SandboxExecutionReconcilerDependencies) {
  const executions = await deps.list();
  const results = await Promise.allSettled(
    executions.map(async ({ scope, sandboxId, state }) => {
      try {
        if (state === "finalizing" || state === "detaching") {
          if (!sandboxId) throw new Error("finalizing sandbox execution has no resource id");
          try {
            if (state === "detaching") return await deps.detach(scope, sandboxId);
            const finalization = await deps.finalize(scope, sandboxId);
            await deps.retain(scope, sandboxId);
            await deps.released(scope, { outcome: "retained", finalization });
          } catch (error) {
            if (!workspaceFinalizationIsObsolete(error)) throw error;
            await deps.released(scope, {
              outcome: isMissingSandboxResourceError(error) ? "resource_missing" : "superseded",
            });
          }
          return;
        }
        let terminal: SandboxTerminalRecord = { outcome: "destroyed" };
        try {
          await deps.destroy(scope);
        } catch (error) {
          if (!workspaceFinalizationIsObsolete(error)) throw error;
          terminal = {
            outcome: isMissingSandboxResourceError(error) ? "resource_missing" : "superseded",
          };
        }
        await deps.released(scope, terminal);
      } catch (error) {
        await deps.failed(scope, error);
        logger.error({ err: error, runId: scope.run_id }, "sandbox release retry failed");
      }
    }),
  );
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

const RECONCILE_INTERVAL_MS = 30_000;
let reconcileTimer: ReturnType<typeof setInterval> | null = null;

export function startSandboxExecutionReconciler(): void {
  if (reconcileTimer) return;
  reconcileTimer = setInterval(() => {
    void reconcileSandboxExecutions().catch((error) =>
      logger.error({ err: error }, "periodic sandbox execution reconcile failed"),
    );
  }, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref();
}
