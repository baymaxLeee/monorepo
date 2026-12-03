import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";

import type { SandboxSession } from "#runtime/transport";

import { sandboxClient } from "../../../infrastructure/clients/sandbox.js";
import type { SandboxAttemptScope, SandboxScope } from "../../../infrastructure/clients/sandbox.js";
import { logger } from "../../../infrastructure/observability/logger.js";
import { getDb } from "../../../infrastructure/persistence/index.js";
import {
  sessionTurnAttempts,
  sessionTurnLeases,
  sessionTurnSandboxExecutions,
} from "../../../infrastructure/persistence/schema.js";
import {
  isMissingSandboxResourceError,
  persistCloudWorkspace,
  type WorkspaceFinalizationSummary,
  workspaceFinalizationIsObsolete,
} from "../../cloud-workspace.js";
import { delegationRootSessionId } from "./delegation.js";

export interface SandboxTerminalRecord {
  outcome: "retained" | "destroyed" | "resource_missing" | "superseded";
  finalization?: WorkspaceFinalizationSummary;
}

export interface SandboxExecutionLifecycle {
  restoring(scope: SandboxAttemptScope): Promise<SandboxScope>;
  active(scope: SandboxScope, session: SandboxSession): Promise<void>;
  finalizing(scope: SandboxScope): Promise<void>;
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
      const [attempt] = await tx
        .select({
          status: sessionTurnAttempts.status,
          workspaceGeneration: sessionTurnAttempts.workspaceGeneration,
        })
        .from(sessionTurnAttempts)
        .where(
          and(
            eq(sessionTurnAttempts.sessionId, scope.session_id),
            eq(sessionTurnAttempts.turnId, scope.run_id),
            eq(sessionTurnAttempts.attemptEpoch, BigInt(scope.attempt_epoch)),
          ),
        )
        .for("update");
      if (!attempt || attempt.status !== "running") {
        throw new Error("sandbox Turn attempt is not running");
      }
      const workspaceGeneration = BigInt(attempt.workspaceGeneration);
      if (workspaceGeneration <= 0n) throw new Error("sandbox Turn attempt has no workspace generation");
      let environment: SandboxScope["environment"];
      if (rootSessionId !== scope.session_id) {
        const [execution] = await tx
          .select({
            turnId: sessionTurnSandboxExecutions.turnId,
            attemptEpoch: sessionTurnSandboxExecutions.attemptEpoch,
            workspaceGeneration: sessionTurnSandboxExecutions.workspaceGeneration,
          })
          .from(sessionTurnSandboxExecutions)
          .innerJoin(
            sessionTurnLeases,
            and(
              eq(sessionTurnLeases.sessionId, sessionTurnSandboxExecutions.sessionId),
              eq(sessionTurnLeases.turnId, sessionTurnSandboxExecutions.turnId),
              eq(sessionTurnLeases.attemptEpoch, sessionTurnSandboxExecutions.attemptEpoch),
            ),
          )
          .where(
            and(
              eq(sessionTurnSandboxExecutions.sessionId, rootSessionId),
              eq(sessionTurnSandboxExecutions.state, "active"),
              gt(sessionTurnLeases.expiresAt, new Date()),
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
    const [row] = await getDb()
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
  async finalizing(scope) {
    const [row] = await getDb()
      .update(sessionTurnSandboxExecutions)
      .set({ state: "finalizing", lastError: null, updatedAt: new Date() })
      .where(
        and(
          eq(sessionTurnSandboxExecutions.sessionId, scope.session_id),
          eq(sessionTurnSandboxExecutions.turnId, scope.run_id),
          eq(sessionTurnSandboxExecutions.attemptEpoch, BigInt(scope.attempt_epoch)),
          eq(sessionTurnSandboxExecutions.state, "active"),
        ),
      )
      .returning({ runId: sessionTurnSandboxExecutions.turnId });
    if (!row) throw new Error("sandbox execution did not transition from active to finalizing");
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
          eq(sessionTurnSandboxExecutions.state, "finalizing"),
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
          inArray(sessionTurnSandboxExecutions.state, ["finalizing", "releasing"]),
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
  finalize(scope: SandboxScope, sandboxId: string): Promise<WorkspaceFinalizationSummary>;
  retain(scope: SandboxScope, sandboxId: string): Promise<void>;
  releasing(scope: SandboxScope, error?: unknown): Promise<void>;
  destroy(scope: SandboxScope): Promise<void>;
  released(scope: SandboxScope, terminal: SandboxTerminalRecord): Promise<void>;
  failed(scope: SandboxScope, error: unknown): Promise<void>;
}

export const sandboxExecutionReconciliationState = sql`CASE WHEN ${sessionTurnSandboxExecutions.state} IN ('active', 'finalizing') AND ${sessionTurnSandboxExecutions.environment} IS NULL AND ${sessionTurnSandboxExecutions.sandboxId} IS NOT NULL THEN 'finalizing' ELSE 'releasing' END`;

const reconcilerDefaults: SandboxExecutionReconcilerDependencies = {
  async list() {
    const now = new Date();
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
            inArray(sessionTurnSandboxExecutions.state, ["restoring", "active", "finalizing", "releasing"]),
            or(
              eq(sessionTurnSandboxExecutions.state, "releasing"),
              isNull(sessionTurnLeases.turnId),
              lte(sessionTurnLeases.expiresAt, now),
            ),
          ),
        )
        .orderBy(sessionTurnSandboxExecutions.updatedAt)
        .limit(100)
        .for("update", { of: sessionTurnSandboxExecutions });
      for (const { execution } of candidates) {
        await tx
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
          );
      }
      return candidates.map(({ execution }) => execution);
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
      state:
        !row.environment && (row.state === "active" || row.state === "finalizing") && row.sandboxId
          ? "finalizing"
          : "releasing",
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
          inArray(sessionTurnSandboxExecutions.state, ["releasing", "finalizing"]),
        ),
      );
  },
};

export async function reconcileSandboxExecutions(
  deps: SandboxExecutionReconcilerDependencies = reconcilerDefaults,
): Promise<void> {
  const executions = await deps.list();
  await Promise.all(
    executions.map(async ({ scope, sandboxId, state }) => {
      try {
        if (state === "finalizing") {
          if (!sandboxId) throw new Error("finalizing sandbox execution has no resource id");
          try {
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
}

export async function markSandboxExecutionsReleasing(
  turns: ReadonlyArray<{ sessionId: string; turnId: string }>,
): Promise<void> {
  if (turns.length === 0) return;
  await getDb()
    .update(sessionTurnSandboxExecutions)
    .set({
      state: sandboxExecutionReconciliationState,
      updatedAt: new Date(),
    })
    .where(
      and(
        or(
          ...turns.map((turn) =>
            and(
              eq(sessionTurnSandboxExecutions.sessionId, turn.sessionId),
              eq(sessionTurnSandboxExecutions.turnId, turn.turnId),
            ),
          ),
        ),
        inArray(sessionTurnSandboxExecutions.state, ["restoring", "active", "finalizing", "releasing"]),
      ),
    );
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
