import {
  canonicalDigest,
  emptySessionView,
  foldLine,
  isRuntimePersistenceJsonColumn,
  projectRuntimePersistence,
  RUNTIME_PERSISTENCE_PRIMARY_KEYS,
  runtimeChildDeliveryCoordinateKey,
  type AppendCommitResult,
  type AuthorizationMode,
  type RuntimePersistenceRecord,
  type RuntimePersistenceValue,
  type RuntimeSessionCommit,
  type RuntimeSessionStore,
  type RuntimeSessionProjection,
  RuntimeSessionPositionConflictError,
  RuntimeTurnAttemptOwnershipConflictError,
  type CreateRuntimeSessionInput,
  type RuntimeSessionSettings,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptOwnership,
  type RuntimeTurnAttemptSettlement,
  type RuntimeContextCheckpointRecord,
  type SessionView,
} from "@repo/agent-runtime";
import type postgres from "postgres";

import { RUN_LEASE_MS } from "../../application/agent/runs/lease-policy.js";
import { getSql } from "./index.js";

type QuerySql = postgres.Sql | postgres.TransactionSql;
const POSTGRES_TEXT_OID = 25;

interface StoredCommitRow {
  readonly position: number;
  readonly digest: string;
  readonly line_json: RuntimeSessionCommit["line"];
}

function identifier(value: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error(`Invalid Runtime persistence identifier ${value}`);
  return `"${value}"`;
}

function jsonParameter(sql: QuerySql, value: postgres.JSONValue): postgres.Parameter<string> {
  // Drizzle deliberately installs transparent JSON serializers on its postgres.js client.
  // Bind encoded JSON as text and cast in SQL so raw journal writes are independent of
  // whether getDb() initialized Drizzle before or after getSql().
  return sql.typed(JSON.stringify(value), POSTGRES_TEXT_OID);
}

function isJsonContainer(value: RuntimePersistenceValue): boolean {
  return value !== null && typeof value === "object";
}

function parameter(sql: QuerySql, column: string, value: RuntimePersistenceValue): postgres.ParameterOrJSON<never> {
  if (value === null) return value;
  if (isRuntimePersistenceJsonColumn(column)) return jsonParameter(sql, value as postgres.JSONValue);
  if (isJsonContainer(value)) throw new Error(`Runtime persistence column ${column} is not JSON`);
  return value as postgres.ParameterOrJSON<never>;
}

function errorJson(error: RuntimeTurnAttemptSettlement["error"]): postgres.JSONValue | null {
  if (error === undefined) return null;
  return {
    code: error.code,
    message: error.message,
    ...(error.name === undefined ? {} : { name: error.name }),
    ...(error.id === undefined ? {} : { id: error.id }),
    ...(error.hint === undefined ? {} : { hint: error.hint }),
  };
}

function childDeliveryCoordinates(rows: readonly StoredCommitRow[]) {
  const coordinates = new Map<string, { position: number; index: number; at: string }>();
  for (const row of rows) {
    for (const [index, fact] of row.line_json.facts.entries()) {
      if (fact.type !== "child.sent") continue;
      coordinates.set(runtimeChildDeliveryCoordinateKey(fact.data.sessionId, fact.data.childDeliveryId), {
        position: row.position,
        index,
        at: row.line_json.at,
      });
    }
  }
  return coordinates;
}

async function readCommitRows(sql: QuerySql, sessionId: string): Promise<StoredCommitRow[]> {
  const rows = await sql<StoredCommitRow[]>`
    SELECT position, digest, line_json
    FROM session_commits
    WHERE session_id = ${sessionId}
    ORDER BY position
  `;
  return [...rows];
}

function foldStoredCommits(sessionId: string, rows: readonly StoredCommitRow[]): SessionView {
  const view = emptySessionView();
  for (const [expected, row] of rows.entries()) {
    if (Number(row.position) !== expected) {
      throw new Error(`Runtime Session ${sessionId} commit positions are not contiguous`);
    }
    if (canonicalDigest(row.line_json) !== row.digest) {
      throw new Error(`Runtime Session ${sessionId} commit ${row.position} is corrupt`);
    }
    foldLine(view, row.line_json, Number(row.position));
  }
  return view;
}

async function loadProjection(
  sql: QuerySql,
  sessionId: string,
): Promise<{ readonly projection: RuntimeSessionProjection<SessionView>; readonly commits: StoredCommitRow[] }> {
  const [session] = await sql<{ next_commit_position: number }[]>`
    SELECT next_commit_position
    FROM sessions
    WHERE id = ${sessionId}
  `;
  if (!session) throw new Error(`Runtime Session ${sessionId} does not exist`);
  const commits = await readCommitRows(sql, sessionId);
  const view = foldStoredCommits(sessionId, commits);
  const position = Number(session.next_commit_position);
  if (view.position !== position) {
    throw new Error(`Runtime Session ${sessionId} projection position is inconsistent`);
  }
  return { projection: { sessionId, position, view }, commits };
}

async function upsert(sql: QuerySql, table: string, primaryKey: readonly string[], source: RuntimePersistenceRecord) {
  if (!(table in RUNTIME_PERSISTENCE_PRIMARY_KEYS)) {
    throw new Error(`Unknown Runtime persistence table ${table}`);
  }
  const columns = Object.keys(source);
  const updates = columns.filter((column) => !primaryKey.includes(column));
  const values = columns.map((column) => source[column]!);
  const statement = [
    `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(", ")})`,
    `VALUES (${columns.map((column, index) => `$${index + 1}${isRuntimePersistenceJsonColumn(column) ? "::jsonb" : ""}`).join(", ")})`,
    `ON CONFLICT (${primaryKey.map(identifier).join(", ")})`,
    updates.length === 0
      ? "DO NOTHING"
      : `DO UPDATE SET ${updates.map((column) => `${identifier(column)} = EXCLUDED.${identifier(column)}`).join(", ")}`,
  ].join(" ");
  await sql.unsafe(
    statement,
    values.map((value, index) => parameter(sql, columns[index]!, value)),
  );
}

/** PostgreSQL implementation of the one authoritative Runtime Session commit journal. */
export class PostgresRuntimeSessionJournal implements RuntimeSessionStore<SessionView> {
  async createSession(input: CreateRuntimeSessionInput): Promise<void> {
    const at = input.createdAt ?? new Date().toISOString();
    await getSql().begin(async (sql) => {
      await sql`SET CONSTRAINTS ALL DEFERRED`;
      const [existing] = await sql<{ current_settings_revision: number }[]>`
        SELECT current_settings_revision
        FROM sessions
        WHERE id = ${input.sessionId}
        FOR UPDATE
      `;
      if (existing) {
        const [settings] = await sql<
          {
            provider_id: string;
            model: string;
            reasoning_effort: string | null;
            authorization_mode: string;
          }[]
        >`
          SELECT provider_id, model, reasoning_effort, authorization_mode
          FROM session_settings
          WHERE session_id = ${input.sessionId}
            AND revision = ${existing.current_settings_revision}
        `;
        const actual = settings && {
          providerId: settings.provider_id,
          model: settings.model,
          reasoningEffort: settings.reasoning_effort,
          authorizationMode: settings.authorization_mode,
        };
        const expected = {
          providerId: input.settings.providerId,
          model: input.settings.model,
          reasoningEffort: input.settings.reasoningEffort ?? null,
          authorizationMode: input.settings.authorizationMode,
        };
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          throw new Error("Runtime Session identity was reused with different settings");
        }
        return;
      }
      await sql`
        INSERT INTO sessions
          (id, status, next_commit_position, current_settings_revision, selected_turn_id,
           session_json, created_at, updated_at, ended_at)
        VALUES
          (${input.sessionId}, 'new', 0, 1, NULL,
           ${jsonParameter(sql, emptySessionView().session as unknown as postgres.JSONValue)}::jsonb, ${at}, ${at}, NULL)
      `;
      await sql`
        INSERT INTO session_settings
          (session_id, revision, provider_id, model, reasoning_effort, authorization_mode, created_at)
        VALUES
          (${input.sessionId}, 1, ${input.settings.providerId}, ${input.settings.model},
           ${input.settings.reasoningEffort ?? null}, ${input.settings.authorizationMode}, ${at})
      `;
    });
  }

  async appendSettings(
    sessionId: string,
    expectedRevision: number,
    settings: RuntimeSessionSettings,
    at = new Date().toISOString(),
  ): Promise<number> {
    return getSql().begin(async (sql) => {
      await sql`SET CONSTRAINTS ALL DEFERRED`;
      const [current] = await sql<{ current_settings_revision: number }[]>`
        SELECT current_settings_revision
        FROM sessions
        WHERE id = ${sessionId}
        FOR UPDATE
      `;
      if (!current) throw new Error(`Runtime Session ${sessionId} does not exist`);
      if (Number(current.current_settings_revision) !== expectedRevision) {
        throw new Error(`Runtime settings revision conflict: expected ${expectedRevision}`);
      }
      const revision = expectedRevision + 1;
      await sql`
        INSERT INTO session_settings
          (session_id, revision, provider_id, model, reasoning_effort, authorization_mode, created_at)
        VALUES
          (${sessionId}, ${revision}, ${settings.providerId}, ${settings.model},
           ${settings.reasoningEffort ?? null}, ${settings.authorizationMode}, ${at})
      `;
      await sql`
        UPDATE sessions
        SET current_settings_revision = ${revision}, updated_at = ${at}
        WHERE id = ${sessionId}
      `;
      return revision;
    });
  }

  async load(sessionId: string): Promise<RuntimeSessionProjection<SessionView>> {
    return getSql().begin(
      "isolation level repeatable read read only",
      async (sql) => (await loadProjection(sql, sessionId)).projection,
    );
  }

  async append(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit);
  }

  async appendWithTurnAttempt(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    attempt: RuntimeTurnAttemptRecord,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit, { type: "start", attempt });
  }

  async appendWithTurnAttemptSettlement(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    settlement: RuntimeTurnAttemptSettlement,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit, { type: "settle", settlement });
  }

  async appendForTurnAttempt(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    ownership: RuntimeTurnAttemptOwnership,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit, { type: "write", ownership });
  }

  async appendAfterTurnAttemptInterruption(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    ownership: RuntimeTurnAttemptOwnership,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit, { type: "interrupted", ownership });
  }

  async appendWithContextCheckpoint(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    checkpoint: RuntimeContextCheckpointRecord,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit, { type: "checkpoint", checkpoint });
  }

  private async appendTransaction(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    turnAttempt?:
      | { readonly type: "start"; readonly attempt: RuntimeTurnAttemptRecord }
      | { readonly type: "settle"; readonly settlement: RuntimeTurnAttemptSettlement }
      | { readonly type: "write"; readonly ownership: RuntimeTurnAttemptOwnership }
      | { readonly type: "interrupted"; readonly ownership: RuntimeTurnAttemptOwnership }
      | { readonly type: "checkpoint"; readonly checkpoint: RuntimeContextCheckpointRecord },
  ): Promise<AppendCommitResult<SessionView>> {
    if (commit.line.facts.length === 0) throw new Error("Runtime Session commits must contain at least one fact");
    if (canonicalDigest(commit.line) !== commit.digest) throw new Error("Runtime Session commit digest is invalid");
    return getSql().begin(async (sql) => {
      await sql`SET CONSTRAINTS ALL DEFERRED`;
      const [duplicate] = await sql<{ digest: string }[]>`
        SELECT digest
        FROM session_commits
        WHERE session_id = ${sessionId} AND commit_id = ${commit.commitId}
      `;
      if (duplicate) {
        if (duplicate.digest !== commit.digest) throw new Error("Runtime Session commit identity conflict");
        return { type: "already-committed", projection: (await loadProjection(sql, sessionId)).projection };
      }

      const [session] = await sql<
        { next_commit_position: number; current_settings_revision: number; created_at: string }[]
      >`
        SELECT next_commit_position, current_settings_revision, created_at
        FROM sessions
        WHERE id = ${sessionId}
        FOR UPDATE
      `;
      if (!session) throw new Error(`Runtime Session ${sessionId} does not exist`);
      const position = Number(session.next_commit_position);
      if (position !== expectedPosition) {
        throw new RuntimeSessionPositionConflictError(sessionId, expectedPosition, position);
      }

      if (turnAttempt?.type === "write") {
        const ownership = turnAttempt.ownership;
        const [owner] = await sql<{ turn_id: string }[]>`
          SELECT attempt.turn_id
          FROM session_turn_attempts AS attempt
          INNER JOIN session_turn_leases AS lease
            ON lease.session_id = attempt.session_id
           AND lease.turn_id = attempt.turn_id
           AND lease.attempt_epoch = attempt.attempt_epoch
          WHERE attempt.session_id = ${sessionId}
            AND attempt.turn_id = ${ownership.turnId}
            AND attempt.attempt_epoch = ${ownership.attemptEpoch}
            AND attempt.status IN ('preparing', 'running')
            AND lease.expires_at > NOW()
          FOR UPDATE OF attempt, lease
        `;
        if (!owner) throw new Error("Runtime semantic write lost physical Turn ownership");
      }

      if (turnAttempt?.type === "interrupted") {
        const ownership = turnAttempt.ownership;
        const [owner] = await sql<{ attempt_epoch: number; status: string }[]>`
          SELECT attempt_epoch, status
          FROM session_turn_attempts
          WHERE session_id = ${sessionId}
            AND turn_id = ${ownership.turnId}
          ORDER BY attempt_epoch DESC
          LIMIT 1
          FOR UPDATE
        `;
        if (!owner || Number(owner.attempt_epoch) !== ownership.attemptEpoch || owner.status !== "interrupted") {
          throw new RuntimeTurnAttemptOwnershipConflictError(sessionId, ownership, "interrupted-terminalization");
        }
      }

      const loaded = await loadProjection(sql, sessionId);
      foldLine(loaded.projection.view, commit.line, position);
      await sql`
        INSERT INTO session_commits (session_id, position, commit_id, digest, line_json, committed_at)
        VALUES (${sessionId}, ${position}, ${commit.commitId}, ${commit.digest},
          ${jsonParameter(sql, commit.line as unknown as postgres.JSONValue)}::jsonb, ${commit.line.at})
      `;
      const commits = [...loaded.commits, { position, digest: commit.digest, line_json: commit.line }];
      for (const projection of projectRuntimePersistence(
        sessionId,
        loaded.projection.view,
        childDeliveryCoordinates(commits),
      )) {
        for (const source of projection.records) {
          const record: Record<string, RuntimePersistenceValue> = { ...source };
          if (projection.table === "sessions") {
            record.current_settings_revision = Number(session.current_settings_revision);
            record.created_at = String(session.created_at);
            record.updated_at = commit.line.at;
          }
          await upsert(sql, projection.table, projection.primaryKey, record);
        }
      }
      if (turnAttempt?.type === "start") {
        const attempt = turnAttempt.attempt;
        await sql`
          INSERT INTO session_turn_attempts
            (session_id, turn_id, attempt_epoch, operation, owner_token, history_revision,
             settings_revision, next_settings_revision, workspace_generation, status,
             error_json, started_at, ended_at)
          VALUES
            (${sessionId}, ${attempt.turnId}, ${attempt.attemptEpoch}, ${attempt.operation},
             ${attempt.ownerToken}, ${attempt.historyRevision}, ${attempt.settingsRevision},
             ${attempt.nextSettingsRevision}, ${attempt.workspaceGeneration}, ${attempt.status},
             NULL, ${attempt.startedAt}, NULL)
        `;
        if (attempt.operation === "interaction-response") {
          const [boundary] = await sql<
            {
              history_digest: string;
              boundary_ordinal: number;
              model_run_id: string | null;
              instruction_digest: string;
              tool_catalog_digest: string;
              workspace_digest: string;
              compactor_version: string;
              remote_binding_json: postgres.JSONValue | null;
              snapshot_json: postgres.JSONValue;
            }[]
          >`
            SELECT boundary_ordinal, model_run_id, history_digest, instruction_digest, tool_catalog_digest, workspace_digest,
                   compactor_version, remote_binding_json, snapshot_json
            FROM session_turn_recovery_boundaries
            WHERE session_id = ${sessionId} AND turn_id = ${attempt.turnId}
            ORDER BY attempt_epoch DESC, boundary_ordinal DESC
            LIMIT 1
          `;
          if (!boundary) throw new Error("Interaction response Turn has no recovery boundary");
          const snapshot = structuredClone(boundary.snapshot_json) as {
            execution?: { operation?: string };
          };
          if (!snapshot.execution) throw new Error("Interaction response recovery snapshot has no execution binding");
          snapshot.execution.operation = "interaction-response";
          await sql`
            INSERT INTO session_turn_recovery_boundaries
              (session_id, turn_id, attempt_epoch, boundary_ordinal, model_run_id, commit_position,
               history_revision, settings_revision, history_digest, instruction_digest,
               tool_catalog_digest, workspace_digest, compactor_version, remote_binding_json,
               snapshot_json, created_at)
            VALUES
              (${sessionId}, ${attempt.turnId}, ${attempt.attemptEpoch}, ${boundary.boundary_ordinal},
               ${boundary.model_run_id}, ${position},
               ${attempt.historyRevision}, ${attempt.settingsRevision}, ${boundary.history_digest},
               ${boundary.instruction_digest}, ${boundary.tool_catalog_digest}, ${boundary.workspace_digest},
               ${boundary.compactor_version}, ${boundary.remote_binding_json === null ? null : jsonParameter(sql, boundary.remote_binding_json)}::jsonb,
               ${jsonParameter(sql, snapshot as postgres.JSONValue)}::jsonb, ${attempt.startedAt})
          `;
        }
        const leaseStartedAt = new Date(attempt.startedAt);
        await sql`
          INSERT INTO session_turn_leases
            (session_id, turn_id, attempt_epoch, input_boundary_closed, heartbeat_at, expires_at)
          VALUES
            (${sessionId}, ${attempt.turnId}, ${attempt.attemptEpoch}, FALSE, ${attempt.startedAt},
             ${new Date(leaseStartedAt.getTime() + RUN_LEASE_MS).toISOString()})
        `;
      } else if (turnAttempt?.type === "settle") {
        const settlement = turnAttempt.settlement;
        const updated = await sql<{ turn_id: string }[]>`
          UPDATE session_turn_attempts
          SET status = ${settlement.status},
              error_json = ${settlement.error === undefined ? null : jsonParameter(sql, errorJson(settlement.error)!)}::jsonb,
              ended_at = ${settlement.endedAt}
          WHERE session_id = ${sessionId}
            AND turn_id = ${settlement.turnId}
            AND attempt_epoch = ${settlement.attemptEpoch}
            AND status IN ('preparing', 'running', 'waiting', 'cancelling')
          RETURNING turn_id
        `;
        if (updated.length !== 1) throw new Error("Runtime Turn attempt settlement lost ownership");
      } else if (turnAttempt?.type === "checkpoint") {
        const record = turnAttempt.checkpoint;
        const [owner] = await sql<{ attempt_epoch: number; status: string }[]>`
          SELECT attempt.attempt_epoch, attempt.status
          FROM session_turn_attempts AS attempt
          INNER JOIN session_turn_leases AS lease
            ON lease.session_id = attempt.session_id
           AND lease.turn_id = attempt.turn_id
           AND lease.attempt_epoch = attempt.attempt_epoch
          WHERE attempt.session_id = ${sessionId} AND attempt.turn_id = ${record.coveredTurnId}
            AND lease.expires_at > NOW()
          ORDER BY attempt.attempt_epoch DESC
          LIMIT 1
          FOR UPDATE OF attempt, lease
        `;
        if (
          !owner ||
          Number(owner.attempt_epoch) !== record.turnAttemptEpoch ||
          !["preparing", "running"].includes(owner.status)
        ) {
          throw new Error("Runtime context checkpoint lost physical Turn ownership");
        }
        const nextRevision = (record.checkpoint.expectedRevision ?? 0) + 1;
        const state = jsonParameter(sql, {
          coveredThroughMessageId: record.checkpoint.coveredThroughMessageId,
          state: record.checkpoint.state,
        } as postgres.JSONValue);
        if (record.checkpoint.expectedRevision == null) {
          await sql`
            INSERT INTO session_context_checkpoints
              (session_id, revision, context_change_id, covered_turn_id, source_history_revision,
               source_history_digest, instruction_digest, tool_catalog_digest, workspace_digest,
               compactor_version, remote_binding_json, state_json, estimated_tokens, created_at)
            VALUES
              (${sessionId}, ${nextRevision}, ${record.changeId}, ${record.coveredTurnId},
               ${record.binding.sourceHistoryRevision}, ${record.binding.sourceHistoryDigest},
               ${record.binding.instructionDigest}, ${record.binding.toolCatalogDigest},
               ${record.binding.workspaceDigest}, ${record.binding.compactorVersion},
               ${record.binding.remoteBinding == null ? null : jsonParameter(sql, record.binding.remoteBinding)}::jsonb,
               ${state}::jsonb, ${record.checkpoint.estimatedTokens}, ${commit.line.at})
          `;
        } else {
          const updated = await sql<{ revision: bigint }[]>`
            UPDATE session_context_checkpoints
            SET revision = ${nextRevision}, context_change_id = ${record.changeId},
                covered_turn_id = ${record.coveredTurnId},
                source_history_revision = ${record.binding.sourceHistoryRevision},
                source_history_digest = ${record.binding.sourceHistoryDigest},
                instruction_digest = ${record.binding.instructionDigest},
                tool_catalog_digest = ${record.binding.toolCatalogDigest},
                workspace_digest = ${record.binding.workspaceDigest},
                compactor_version = ${record.binding.compactorVersion},
                remote_binding_json = ${record.binding.remoteBinding == null ? null : jsonParameter(sql, record.binding.remoteBinding)}::jsonb,
                state_json = ${state}::jsonb, estimated_tokens = ${record.checkpoint.estimatedTokens},
                created_at = ${commit.line.at}
            WHERE session_id = ${sessionId} AND revision = ${record.checkpoint.expectedRevision}
            RETURNING revision
          `;
          if (updated.length !== 1) throw new Error("session context checkpoint revision conflict");
        }
      }
      return {
        type: "committed",
        projection: {
          sessionId,
          position: loaded.projection.view.position,
          view: loaded.projection.view,
        },
      };
    });
  }
}
