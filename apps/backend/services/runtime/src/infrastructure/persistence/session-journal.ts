import {
  prepareJournalCommit,
  emptySessionView,
  replaySessionCommits,
  SessionCommands,
  SessionProjectionContext,
  isRuntimePersistenceJsonColumn,
  projectSessionCommit,
  RUNTIME_SESSION_PERSISTENCE_PRIMARY_KEYS,
  type AppendCommitResult,
  type RuntimePersistenceRecord,
  type RuntimePersistenceValue,
  type ProgramCursor,
  type RuntimeSessionCommit,
  type RuntimeCommitGuard,
  type RuntimeMailboxDelivery,
  type RuntimeSessionStore,
  type RuntimeSessionRead,
  RuntimeSessionPositionConflictError,
  TurnAbortError,
  RuntimeTurnAttemptOwnershipConflictError,
  subscribeSessionLines,
  type CreateRuntimeSessionInput,
  type RuntimeSessionSettings,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptOwnership,
  type RuntimeTurnAttemptSettlement,
  type RuntimeContextCheckpointRecord,
  type RuntimeHostOperationRecord,
  type SessionView,
} from "@repo/runtime-core";
import type postgres from "postgres";

import { RUN_LEASE_MS } from "../../application/agent/runs/lease-policy.js";
import {
  MODEL_RUN_SETTINGS_CHANNEL,
  serializeModelRunSettings,
  type ModelRunSettings,
} from "../../application/model-run-settings.js";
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

export function foldStoredCommits(sessionId: string, rows: readonly StoredCommitRow[], head: number): SessionView {
  return replaySessionCommits(sessionId, emptySessionView(), rows, head);
}

async function readView(
  sql: QuerySql,
  context: SessionProjectionContext,
  incarnation: string,
  head: number,
  position = head,
) {
  const prefix = context.prefix(incarnation, head, position);
  if (prefix.position === position) return prefix;
  const rows = await sql<StoredCommitRow[]>`
    SELECT position, digest, line_json FROM session_commits
    WHERE session_id = ${context.sessionId} AND position >= ${prefix.position} AND position < ${position}
    ORDER BY position
  `;
  return replaySessionCommits(context.sessionId, prefix, rows, position);
}

async function upsert(sql: QuerySql, table: string, primaryKey: readonly string[], source: RuntimePersistenceRecord) {
  if (!(table in RUNTIME_SESSION_PERSISTENCE_PRIMARY_KEYS)) {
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

// Resolve the revision in a separate statement after taking the Session
// lock. A concurrent settings commit can advance the revision while we wait.
// A joined FOR UPDATE could then look for that revision in the old snapshot.
export async function lockSessionSettings(sql: postgres.TransactionSql, sessionId: string) {
  const [session] = await sql<{ current_settings_revision: string }[]>`
    SELECT current_settings_revision FROM sessions WHERE id = ${sessionId} FOR UPDATE
  `;
  if (!session) return;
  const [settings] = await sql<RuntimeSessionSettings[]>`
    SELECT provider_id AS "providerId", model, reasoning_effort AS "reasoningEffort",
           authorization_mode AS "authorizationMode"
    FROM session_settings WHERE session_id = ${sessionId} AND revision = ${session.current_settings_revision}
  `;
  if (!settings) throw new Error(`Runtime Session ${sessionId} is missing its current settings`);
  return { revision: session.current_settings_revision, settings };
}

/** PostgreSQL implementation of the one authoritative Runtime Session commit journal. */
export class PostgresRuntimeSessionJournal implements RuntimeSessionStore<SessionView> {
  // A fork uses its own short-lived journal so file claims and import commit
  // share a transaction without publishing uncommitted views to live readers.
  constructor(private readonly transaction?: postgres.TransactionSql) {}

  private transact<T>(run: (sql: postgres.TransactionSql) => Promise<T>, options = "isolation level read committed") {
    return this.transaction ? run(this.transaction) : getSql().begin(options, run);
  }

  async loadProgramCursor(sessionId: string, callId: string) {
    const sql = this.transaction ?? getSql();
    const [row] = await sql<{ state_json: ProgramCursor }[]>`SELECT state_json FROM session_program_cursors
      WHERE session_id=${sessionId} AND call_id=${callId}`;
    return row?.state_json;
  }

  async dispatchHostOperation(sessionId: string, operation: RuntimeHostOperationRecord) {
    const sql = this.transaction ?? getSql();
    const inserted = await sql<{ operation_id: string }[]>`INSERT INTO session_host_operations(
      session_id,operation_id,input_digest,host_execution_id,host_incarnation,host_capability_digest,state,dispatched_at
    ) VALUES(
      ${sessionId},${operation.operationId},${operation.inputDigest},${operation.hostExecutionId},
      ${operation.hostIncarnation},${operation.hostCapabilityDigest},${operation.state},${operation.dispatchedAt}
    ) ON CONFLICT(session_id,operation_id) DO NOTHING RETURNING operation_id`;
    const stored = await this.loadHostOperation(sessionId, operation.operationId);
    if (!stored) throw new Error("host operation insert was not persisted");
    return { admitted: inserted.length === 1, operation: stored };
  }

  async settleHostOperation(
    sessionId: string,
    operationId: string,
    owner: Pick<RuntimeHostOperationRecord, "hostExecutionId" | "hostIncarnation">,
    settlement: Pick<RuntimeHostOperationRecord, "state" | "output" | "modelOutput" | "error" | "endedAt">,
  ) {
    const sql = this.transaction ?? getSql();
    const updated = await sql<{ operation_id: string }[]>`UPDATE session_host_operations SET
      state=${settlement.state},
      output_json=${settlement.output === undefined ? null : jsonParameter(sql, settlement.output as postgres.JSONValue)}::jsonb,
      model_output_json=${settlement.modelOutput === undefined ? null : jsonParameter(sql, settlement.modelOutput as postgres.JSONValue)}::jsonb,
      error_json=${settlement.error === undefined ? null : jsonParameter(sql, settlement.error as unknown as postgres.JSONValue)}::jsonb,
      ended_at=${settlement.endedAt ?? new Date().toISOString()}
      WHERE session_id=${sessionId} AND operation_id=${operationId} AND state='running'
        AND host_execution_id=${owner.hostExecutionId} AND host_incarnation=${owner.hostIncarnation}
      RETURNING operation_id`;
    const stored = await this.loadHostOperation(sessionId, operationId);
    if (!stored) throw new Error(`host operation ${operationId} was not started`);
    if (stored.hostExecutionId !== owner.hostExecutionId || stored.hostIncarnation !== owner.hostIncarnation) {
      throw new Error("host operation terminal write lost physical owner fencing");
    }
    if (updated.length === 0 && stored.state !== settlement.state)
      throw new Error("host operation is already terminal");
    return stored;
  }

  async loadHostOperation(sessionId: string, operationId: string): Promise<RuntimeHostOperationRecord | null> {
    const sql = this.transaction ?? getSql();
    const [row] = await sql<Record<string, unknown>[]>`
      SELECT * FROM session_host_operations WHERE session_id=${sessionId} AND operation_id=${operationId}`;
    if (!row) return null;
    return {
      operationId: String(row.operation_id),
      inputDigest: String(row.input_digest),
      hostExecutionId: String(row.host_execution_id),
      hostIncarnation: String(row.host_incarnation),
      hostCapabilityDigest: String(row.host_capability_digest),
      state: String(row.state) as RuntimeHostOperationRecord["state"],
      ...(row.output_json == null ? {} : { output: row.output_json }),
      ...(row.model_output_json == null ? {} : { modelOutput: row.model_output_json }),
      ...(row.error_json == null ? {} : { error: row.error_json as RuntimeHostOperationRecord["error"] }),
      dispatchedAt: new Date(String(row.dispatched_at)).toISOString(),
      ...(row.ended_at == null ? {} : { endedAt: new Date(String(row.ended_at)).toISOString() }),
    };
  }

  subscribe(sessionId: string, fromPosition: number, signal?: AbortSignal): ReturnType<typeof subscribeSessionLines> {
    const sql = getSql();
    return subscribeSessionLines(sessionId, fromPosition, signal, {
      watch: async (wake) => {
        const listener = await sql.listen(
          "runtime_session_commit",
          (id) => {
            if (id === sessionId) wake();
          },
          wake,
        );
        return () => listener.unlisten();
      },
      read: async (position, limit) => {
        const rows = await sql<(StoredCommitRow & { head: number })[]>`
          SELECT s.next_commit_position AS head, c.position, c.digest, c.line_json
          FROM sessions s LEFT JOIN session_commits c ON c.session_id=s.id AND c.position >= ${position}
          WHERE s.id=${sessionId} ORDER BY c.position LIMIT ${limit}
        `;
        return { head: Number(rows[0]?.head ?? 0), rows: rows.filter((row) => row.position !== null) };
      },
    });
  }

  async createSession(input: CreateRuntimeSessionInput, parent?: { sessionId: string; taskId: string }): Promise<void> {
    const at = input.createdAt ?? new Date().toISOString();
    await this.transact(async (sql) => {
      await sql`SET CONSTRAINTS ALL DEFERRED`;
      // Serialize late child materialization with parent finalization. An
      // independent history fork has no edge and uses ordinary creation.
      if (parent) {
        await sql`SELECT id FROM sessions WHERE id IN (${parent.sessionId},${input.sessionId}) ORDER BY id FOR UPDATE`;
        const [link] = await sql`SELECT edge.id FROM session_child_sessions edge
          JOIN sessions p ON p.id=edge.session_id
          JOIN session_tasks task ON task.session_id=p.id AND task.id=edge.owner_id
          WHERE p.id=${parent.sessionId} AND p.status='open' AND edge.id=${input.sessionId}
            AND edge.owner_type='task' AND task.id=${parent.taskId} AND task.status='running'`;
        if (!link) throw new Error("Delegated session no longer has a running parent task");
      }
      const existing = await lockSessionSettings(sql, input.sessionId);
      if (existing && parent) return;
      if (existing) {
        const actual = existing.settings;
        if (
          actual.providerId !== input.settings.providerId ||
          actual.model !== input.settings.model ||
          actual.reasoningEffort !== (input.settings.reasoningEffort ?? null) ||
          actual.authorizationMode !== input.settings.authorizationMode
        ) {
          throw new Error("Runtime Session identity was reused with different settings");
        }
        return;
      }
      await sql`
        INSERT INTO sessions
          (id, status, next_commit_position, current_settings_revision, selected_turn_id,
           created_at, updated_at, ended_at)
        VALUES
          (${input.sessionId}, 'new', 0, 1, NULL,
           ${at}, ${at}, NULL)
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

  async appendSettings(sessionId: string, patch: Partial<RuntimeSessionSettings>) {
    return this.transact(async (sql) => {
      const session = await lockSessionSettings(sql, sessionId);
      if (!session) return null;
      const current = session.settings;
      const settings = {
        providerId: patch.providerId ?? current.providerId,
        model: patch.model ?? current.model,
        reasoningEffort: patch.reasoningEffort ?? current.reasoningEffort ?? "medium",
        authorizationMode: patch.authorizationMode ?? current.authorizationMode,
      };
      if (
        settings.providerId === current.providerId &&
        settings.model === current.model &&
        settings.reasoningEffort === (current.reasoningEffort ?? "medium") &&
        settings.authorizationMode === current.authorizationMode
      )
        return { wake: false };

      await sql`SELECT turn_id FROM session_turn_leases WHERE session_id=${sessionId} FOR UPDATE`;
      const [owner] = await sql<{ turn_id: string; attempt_epoch: string }[]>`
        SELECT attempt.turn_id, attempt.attempt_epoch
        FROM session_turn_attempts AS attempt
        JOIN session_turn_leases AS lease USING (session_id, turn_id, attempt_epoch)
        WHERE attempt.session_id = ${sessionId}
          AND attempt.status = 'running'
          AND lease.expires_at > clock_timestamp()
        FOR UPDATE OF attempt, lease
      `;
      const revision = (BigInt(session.revision) + 1n).toString();
      const at = new Date().toISOString();
      await sql`
        INSERT INTO session_settings
          (session_id, revision, provider_id, model, reasoning_effort, authorization_mode, created_at)
        VALUES
          (${sessionId}, ${revision}, ${settings.providerId}, ${settings.model},
           ${settings.reasoningEffort}, ${settings.authorizationMode}, ${at})
      `;
      await sql`
        UPDATE sessions
        SET current_settings_revision = ${revision}, updated_at = ${at}
        WHERE id = ${sessionId}
      `;
      let wake = false;
      if (
        current.authorizationMode !== settings.authorizationMode &&
        (owner ||
          (await sql`SELECT 1 FROM session_turns WHERE session_id = ${sessionId} AND status = 'running' LIMIT 1`)
            .length)
      ) {
        // Keep the projection private until the settings and withdrawal commit together.
        const journal = new PostgresRuntimeSessionJournal(sql);
        const { view } = await journal.load(sessionId);
        const commit = SessionCommands.authorizationChange(view, settings.authorizationMode, at);
        if (commit) {
          await journal.append(sessionId, view.position, commit);
          wake = true;
        }
      }
      if (owner) {
        const notification = serializeModelRunSettings({
          sessionId,
          turnId: owner.turn_id,
          attemptEpoch: BigInt(owner.attempt_epoch),
          revision: BigInt(revision),
          ...settings,
          reasoningEffort: settings.reasoningEffort as ModelRunSettings["reasoningEffort"],
        });
        await sql`SELECT pg_notify(${MODEL_RUN_SETTINGS_CHANNEL}, ${notification})`;
      }
      return { wake };
    });
  }

  async load(sessionId: string, beforePosition?: number): Promise<RuntimeSessionRead<SessionView>> {
    const context = SessionProjectionContext.open(this, sessionId);
    const { incarnation, view, currentSettingsRevision } = await this.transact(async (sql) => {
      const [session] = await sql<
        { next_commit_position: number; current_settings_revision: string; incarnation: string }[]
      >`
        SELECT s.next_commit_position, s.current_settings_revision, initial.xmin::text AS incarnation
        FROM sessions s JOIN session_settings initial ON initial.session_id=s.id AND initial.revision=1
        WHERE s.id = ${sessionId}
      `;
      if (!session) throw new Error(`Runtime Session ${sessionId} does not exist`);
      const view = await readView(
        sql,
        context,
        session.incarnation,
        Number(session.next_commit_position),
        beforePosition,
      );
      return {
        incarnation: session.incarnation,
        view,
        currentSettingsRevision: Number(session.current_settings_revision),
      };
    }, "isolation level repeatable read read only");
    return { ...context.publish(incarnation, view), currentSettingsRevision };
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
    delivery?: RuntimeMailboxDelivery,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit, { type: "write", ownership, delivery });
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
    submitted: RuntimeSessionCommit,
    turnAttempt?: RuntimeCommitGuard,
  ): Promise<AppendCommitResult<SessionView>> {
    const delivery = turnAttempt?.type === "write" ? turnAttempt.delivery : undefined;
    const { source, mailbox } = await this.transact(async (sql) => {
      await sql`SET CONSTRAINTS ALL DEFERRED`;
      if (delivery)
        await sql`SELECT id FROM sessions WHERE id IN (${sessionId},${delivery.sessionId}) ORDER BY id FOR UPDATE`;
      const source = await this.appendLine(sql, sessionId, expectedPosition, submitted, turnAttempt);
      if (!delivery) return { source, mailbox: undefined };
      const mailbox = await this.appendLine(sql, delivery.sessionId, delivery.expectedPosition, delivery.commit);
      if (mailbox.type !== "committed" || source.type !== "committed")
        throw new Error("Mailbox receipt conflicts with committed delivery");
      return { source, mailbox };
    });
    if (mailbox && delivery)
      SessionProjectionContext.open(this, delivery.sessionId).publish(mailbox.incarnation, mailbox.view);
    return {
      type: source.type,
      projection: SessionProjectionContext.open(this, sessionId).publish(source.incarnation, source.view),
    };
  }

  private async agentRoot(sql: postgres.TransactionSql, sessionId: string) {
    const [root] = await sql<{ id: string; isolation: string }[]>`WITH RECURSIVE ancestors(id) AS (
      SELECT ${sessionId}::text UNION SELECT c.session_id FROM session_child_sessions c JOIN ancestors a ON c.id=a.id WHERE c.owner_type='task'
    ) SELECT id,current_setting('transaction_isolation') AS isolation FROM ancestors a WHERE NOT EXISTS (
      SELECT 1 FROM session_child_sessions c WHERE c.id=a.id AND c.owner_type='task'
    )`;
    if (!root) throw new Error("Agent tree has no root");
    if (this.transaction && root.isolation !== "read committed")
      throw new Error("Agent admission requires a READ COMMITTED transaction");
    return root.id;
  }

  private async countRunningAgents(sql: postgres.TransactionSql, root: string) {
    const [row] = await sql<{ active: number }[]>`WITH RECURSIVE tree(id) AS (
      SELECT ${root}::text UNION SELECT c.id FROM session_child_sessions c JOIN tree ON c.session_id=tree.id WHERE c.owner_type='task'
    ) SELECT count(*)::int AS active FROM session_tasks t JOIN tree ON tree.id=t.session_id
      WHERE t.kind='agent' AND t.status='running'`;
    return row.active;
  }

  private async appendLine(
    sql: postgres.TransactionSql,
    sessionId: string,
    expectedPosition: number,
    submitted: RuntimeSessionCommit,
    turnAttempt?: RuntimeCommitGuard,
  ) {
    const commit = prepareJournalCommit(submitted);
    const context = SessionProjectionContext.open(this, sessionId);
    const [session] = await sql<
      { next_commit_position: number; current_settings_revision: number; created_at: string; incarnation: string }[]
    >`
        SELECT s.next_commit_position, s.current_settings_revision, s.created_at::text AS created_at,
               initial.xmin::text AS incarnation
        FROM sessions s JOIN session_settings initial ON initial.session_id=s.id AND initial.revision=1
        WHERE s.id = ${sessionId}
        FOR UPDATE OF s
      `;
    if (!session) throw new Error(`Runtime Session ${sessionId} does not exist`);
    const [duplicate] = await sql<{ digest: string }[]>`
        SELECT digest
        FROM session_commits
        WHERE session_id = ${sessionId} AND commit_id = ${commit.commitId}
      `;
    if (duplicate?.digest === commit.digest) {
      return {
        type: "already-committed" as const,
        incarnation: session.incarnation,
        view: await readView(sql, context, session.incarnation, Number(session.next_commit_position)),
      };
    }
    const position = Number(session.next_commit_position);
    if (position !== expectedPosition) {
      throw new RuntimeSessionPositionConflictError(sessionId, expectedPosition, position);
    }

    if (duplicate) throw new Error("Runtime Session commit identity conflict");

    // All physical writes use session -> lease -> latest attempt lock order.
    if (turnAttempt) await sql`SELECT turn_id FROM session_turn_leases WHERE session_id=${sessionId} FOR UPDATE`;
    if (turnAttempt?.type === "start") {
      await sql`DELETE FROM session_turn_leases l
          WHERE l.session_id=${sessionId} AND l.expires_at<=clock_timestamp()
          AND EXISTS(SELECT 1 FROM session_turns t WHERE t.session_id=l.session_id AND t.id=l.turn_id AND t.status<>'running')
          AND NOT EXISTS(SELECT 1 FROM session_turn_sandbox_executions s WHERE s.session_id=l.session_id AND s.state<>'released')`;
      const [busy] =
        await sql`SELECT turn_id FROM session_turn_sandbox_executions WHERE session_id=${sessionId} AND state<>'released' LIMIT 1`;
      if (busy) throw new RuntimeTurnAttemptOwnershipConflictError(sessionId, turnAttempt.attempt, "active-write");
    }
    if (turnAttempt?.type === "write" || turnAttempt?.type === "settle" || turnAttempt?.type === "checkpoint") {
      const ownership =
        turnAttempt.type === "write"
          ? turnAttempt.ownership
          : turnAttempt.type === "settle"
            ? turnAttempt.settlement
            : { turnId: turnAttempt.checkpoint.turnId, attemptEpoch: turnAttempt.checkpoint.turnAttemptEpoch };
      const [owner] = await sql<{ attempt_epoch: string; status: string; live: boolean }[]>`
           SELECT a.attempt_epoch,a.status,coalesce(l.expires_at>clock_timestamp(),false) AS live
           FROM session_turn_attempts a LEFT JOIN session_turn_leases l USING(session_id,turn_id,attempt_epoch)
           WHERE a.session_id=${sessionId} AND a.turn_id=${ownership.turnId} ORDER BY a.attempt_epoch DESC LIMIT 1 FOR UPDATE OF a`;
      const cancelling = turnAttempt.type === "settle" && turnAttempt.settlement.status === "cancelled";
      if (
        owner &&
        Number(owner.attempt_epoch) === ownership.attemptEpoch &&
        owner.status === "cancelling" &&
        !cancelling
      )
        throw new TurnAbortError("user-cancelled");
      if (
        !owner ||
        Number(owner.attempt_epoch) !== ownership.attemptEpoch ||
        !(
          (owner.status === "running" && owner.live) ||
          (cancelling && (owner.status === "cancelling" || owner.status === "waiting"))
        )
      ) {
        throw new RuntimeTurnAttemptOwnershipConflictError(sessionId, ownership, "active-write");
      }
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

    const previous = await readView(sql, context, session.incarnation, position);
    const { view, tables, admissionOwner, agentAdmission, closedPrograms } = projectSessionCommit(
      sessionId,
      previous,
      commit.line,
      turnAttempt?.type === "checkpoint" ? turnAttempt.checkpoint : undefined,
    );
    if (agentAdmission) {
      const root = await this.agentRoot(sql, sessionId);
      // Lock before counting so the next READ COMMITTED statement sees the winner.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${root}, 0))`;
      agentAdmission(await this.countRunningAgents(sql, root));
    }
    if (admissionOwner) {
      const { turnId } = admissionOwner;
      const [lease] = await sql<
        { attempt_epoch: string }[]
      >`SELECT attempt_epoch FROM session_turn_leases WHERE session_id=${sessionId} AND turn_id=${turnId} AND expires_at>clock_timestamp() FOR UPDATE`;
      const [owner] = await sql<
        { attempt_epoch: string; status: string }[]
      >`SELECT attempt_epoch,status FROM session_turn_attempts WHERE session_id=${sessionId} AND turn_id=${turnId} ORDER BY attempt_epoch DESC LIMIT 1 FOR UPDATE`;
      admissionOwner.assertCurrent(
        owner && {
          status: owner.status,
          attemptEpoch: Number(owner.attempt_epoch),
          live: lease?.attempt_epoch === owner.attempt_epoch,
        },
      );
    }
    await sql`
        INSERT INTO session_commits (session_id, position, commit_id, digest, line_json, committed_at)
        VALUES (${sessionId}, ${position}, ${commit.commitId}, ${commit.digest},
          ${jsonParameter(sql, commit.line as unknown as postgres.JSONValue)}::jsonb, ${commit.line.at})
      `;
    if (commit.programCursor) {
      const cursor = commit.programCursor;
      await sql`INSERT INTO session_program_cursors(session_id,call_id,state_json)
         VALUES (${sessionId},${cursor.callId},${jsonParameter(sql, cursor as unknown as postgres.JSONValue)}::jsonb)
         ON CONFLICT(session_id,call_id) DO UPDATE SET state_json=EXCLUDED.state_json`;
    }
    for (const callId of closedPrograms)
      await sql`DELETE FROM session_program_cursors WHERE session_id=${sessionId} AND call_id=${callId}`;
    for (const projection of tables) {
      for (const source of projection.records) {
        const record: Record<string, RuntimePersistenceValue> = { ...source };
        if (projection.table === "sessions") {
          record.current_settings_revision = Number(session.current_settings_revision);
          record.created_at = session.created_at;
          record.updated_at = commit.line.at;
        }
        await upsert(sql, projection.table, projection.primaryKey, record);
      }
    }
    if (turnAttempt?.type === "start") {
      const attempt = turnAttempt.attempt;
      if (attempt.settingsRevision !== Number(session.current_settings_revision))
        throw new RuntimeTurnAttemptOwnershipConflictError(sessionId, attempt, "active-write");
      await sql`
          INSERT INTO session_turn_attempts
            (session_id, turn_id, attempt_epoch, operation, history_revision,
             settings_revision, recovery_snapshot_json, status,
             error_json, started_at, ended_at)
          VALUES
            (${sessionId}, ${attempt.turnId}, ${attempt.attemptEpoch}, ${attempt.operation},
             ${attempt.historyRevision}, ${attempt.settingsRevision},
             ${attempt.recoverySnapshot ? JSON.stringify(attempt.recoverySnapshot) : null}, ${attempt.status},
             NULL, ${attempt.startedAt}, NULL)
        `;
      const lease = await sql`
          INSERT INTO session_turn_leases
            (session_id, turn_id, attempt_epoch, heartbeat_at, expires_at)
          VALUES
            (${sessionId}, ${attempt.turnId}, ${attempt.attemptEpoch}, clock_timestamp(),
             clock_timestamp() + ${RUN_LEASE_MS} * interval '1 millisecond')
          ON CONFLICT (session_id) DO NOTHING
          RETURNING attempt_epoch
        `;
      if (!lease.length) throw new RuntimeTurnAttemptOwnershipConflictError(sessionId, attempt, "active-write");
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
          RETURNING turn_id
        `;
      if (updated.length !== 1)
        throw new RuntimeTurnAttemptOwnershipConflictError(sessionId, settlement, "active-write");
    } else if (turnAttempt?.type === "checkpoint") {
      const record = turnAttempt.checkpoint;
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
    await sql`SELECT pg_notify(\'runtime_session_commit\', ${sessionId})`;
    return { type: "committed" as const, view, incarnation: session.incarnation };
  }
}
