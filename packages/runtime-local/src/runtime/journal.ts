import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  normalizePersistedTurnPluginSnapshot,
  toPersistedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import {
  prepareJournalCommit,
  SessionCommands,
  SessionRecovery,
  type RecoveryClaim,
  SessionProjectionContext,
  replaySessionCommits,
  isRuntimePersistenceJsonColumn,
  parseCheckpointState,
  projectSessionCommit,
  type RuntimeSessionPersistenceTableProjection,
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
  RuntimeTurnAttemptOwnershipConflictError,
  subscribeSessionLines,
  type CreateRuntimeSessionInput,
  type RuntimeSessionSettings,
  type RuntimeContextCheckpoint,
  type RuntimeContextCheckpointBinding,
  type TurnRecoveryBoundary,
  type RuntimeContextCheckpointRecord,
  type RuntimeHostOperationRecord,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptOwnership,
  type RuntimeTurnAttemptSettlement,
  type PersistedTurnRecoverySnapshot,
  type SessionView,
  type TurnRecovery,
} from "@repo/runtime-core";

import type { DraftSession } from "./session-store";

const SCHEMA_VERSION = 11;
const APPLICATION_ID = 0x52545632;
const DATABASE_NAME = "local.sqlite";

type SqlValue = string | number | bigint | Uint8Array | null;

export interface StoredLocalContextCheckpoint extends RuntimeContextCheckpoint, RuntimeContextCheckpointBinding {}

type LocalTurnRecoveryBoundary = TurnRecoveryBoundary<number>;

/** Greenfield SQLite implementation of the shared Runtime Session journal. */
export class LocalJournal implements RuntimeSessionStore<SessionView> {
  readonly databasePath: string;
  readonly db: DatabaseSync;
  private readonly committed = new EventTarget();

  subscribe(sessionId: string, fromPosition: number, signal?: AbortSignal) {
    const read = this.db.prepare(`SELECT s.next_commit_position AS head, c.position, c.digest, c.line_json
      FROM sessions s LEFT JOIN session_commits c ON c.session_id=s.id AND c.position>=?
      WHERE s.id=? ORDER BY c.position LIMIT ?`);
    return subscribeSessionLines(sessionId, fromPosition, signal, {
      watch: (wake) => {
        this.committed.addEventListener(sessionId, wake);
        return () => this.committed.removeEventListener(sessionId, wake);
      },
      read: (position, limit) => {
        const rows = read.all(position, sessionId, limit);
        return {
          head: Number(rows[0]?.head ?? 0),
          rows: rows.flatMap((row) =>
            row.position === null
              ? []
              : [
                  {
                    position: Number(row.position),
                    digest: String(row.digest),
                    line_json: JSON.parse(String(row.line_json)) as RuntimeSessionCommit["line"],
                  },
                ],
          ),
        };
      },
    });
  }

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.databasePath = join(directory, DATABASE_NAME);
    this.db = new DatabaseSync(this.databasePath);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
    const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const applicationId = Number(this.db.prepare("PRAGMA application_id").get()?.application_id ?? 0);
    if (version !== 0 && (version !== SCHEMA_VERSION || applicationId !== APPLICATION_ID)) {
      this.db.close();
      throw new Error("本地 Runtime 数据版本已失效，请显式重置本地会话数据库");
    }
    if (version === 0) this.installSchema();
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_program_cursors (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        call_id TEXT NOT NULL,
        state_json TEXT NOT NULL,
        PRIMARY KEY(session_id,call_id)
      )`);
  }

  async loadProgramCursor(sessionId: string, callId: string): Promise<ProgramCursor | undefined> {
    const row = this.db
      .prepare("SELECT state_json FROM session_program_cursors WHERE session_id=? AND call_id=?")
      .get(sessionId, callId);
    return row && JSON.parse(String(row.state_json));
  }

  private installSchema(): void {
    this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE sessions (
        id TEXT NOT NULL PRIMARY KEY,
        status TEXT NOT NULL CHECK(status IN ('new','open','ended')),
        next_commit_position INTEGER NOT NULL CHECK(next_commit_position>=0),
        current_settings_revision INTEGER NOT NULL CHECK(current_settings_revision>0),
        selected_turn_id TEXT,
        title TEXT, has_queued_turn INTEGER NOT NULL DEFAULT 0 CHECK(has_queued_turn IN (0,1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ended_at TEXT,
        FOREIGN KEY(id,current_settings_revision) REFERENCES session_settings(session_id,revision) DEFERRABLE INITIALLY DEFERRED,
        FOREIGN KEY(id,selected_turn_id) REFERENCES session_turns(session_id,id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TABLE session_commits (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK(position>=0),
        commit_id TEXT NOT NULL,
        digest TEXT NOT NULL CHECK(length(digest)>0),
        line_json TEXT NOT NULL CHECK(json_valid(line_json)),
        committed_at TEXT NOT NULL,
        PRIMARY KEY(session_id,position),
        UNIQUE(session_id,commit_id)
      );
      CREATE TABLE session_settings (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK(revision>0),
        provider_id TEXT NOT NULL CHECK(length(trim(provider_id))>0),
        model TEXT NOT NULL CHECK(length(trim(model))>0),
        reasoning_effort TEXT,
        authorization_mode TEXT NOT NULL CHECK(authorization_mode IN ('ask-for-approval','risk-based-approval','full-access')),
        created_at TEXT NOT NULL,
        PRIMARY KEY(session_id,revision)
      );
      CREATE TABLE session_turns (
        id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, cause_json TEXT NOT NULL CHECK(json_valid(cause_json)), follows_turn_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('running','settled')), model_run_count INTEGER NOT NULL CHECK(model_run_count>=0),
        reply_json TEXT CHECK(reply_json IS NULL OR json_valid(reply_json)), outcome TEXT,
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), ended_by_json TEXT CHECK(ended_by_json IS NULL OR json_valid(ended_by_json)),
        started_at TEXT NOT NULL, ended_at TEXT, PRIMARY KEY(session_id,id),
        FOREIGN KEY(session_id,follows_turn_id) REFERENCES session_turns(session_id,id),
        CHECK((closed_position IS NULL)=(closed_index IS NULL)), CHECK(closed_position IS NULL OR closed_position>=introduced_position),
        CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE UNIQUE INDEX session_turns_one_running ON session_turns(session_id) WHERE status='running';
      CREATE TABLE session_model_runs (
        id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        owner_type TEXT NOT NULL CHECK(owner_type IN ('turn','context_change')), owner_id TEXT NOT NULL,
        continuation_json TEXT CHECK(continuation_json IS NULL OR json_valid(continuation_json)),
        settings_revision INTEGER NOT NULL CHECK(settings_revision>0),
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, status TEXT NOT NULL CHECK(status IN ('requested','running','settled')),
        ordinal INTEGER CHECK(ordinal IS NULL OR ordinal>=0), model_id TEXT, provider_attempt INTEGER CHECK(provider_attempt IS NULL OR provider_attempt>=0),
        outcome TEXT, finish_reason TEXT, generation_id TEXT, error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
        usage_json TEXT CHECK(usage_json IS NULL OR json_valid(usage_json)), started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,id), FOREIGN KEY(session_id,settings_revision) REFERENCES session_settings(session_id,revision) DEFERRABLE INITIALLY DEFERRED,
        UNIQUE(session_id,owner_type,owner_id,ordinal), CHECK((closed_position IS NULL)=(closed_index IS NULL)),
        CHECK(closed_position IS NULL OR closed_position>=introduced_position), CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE TABLE session_host_operations (
        session_id TEXT NOT NULL, operation_id TEXT NOT NULL, input_digest TEXT NOT NULL,
        host_execution_id TEXT NOT NULL, host_incarnation TEXT NOT NULL, host_capability_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('running','completed','failed','cancelled')),
        output_json TEXT CHECK(output_json IS NULL OR json_valid(output_json)),
        model_output_json TEXT CHECK(model_output_json IS NULL OR json_valid(model_output_json)),
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
        dispatched_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,operation_id), FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK(state='running' OR ended_at IS NOT NULL)
      );
      CREATE TABLE session_tasks (
        id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, started_by_call_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, kind TEXT NOT NULL, name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','idle','ended')), outcome TEXT, reason TEXT,
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,id), FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        UNIQUE(session_id,started_by_call_id), CHECK((closed_position IS NULL)=(closed_index IS NULL)),
        CHECK(closed_position IS NULL OR closed_position>=introduced_position), CHECK(status!='ended' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE TABLE session_child_sessions (
        id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, turn_id TEXT NOT NULL,
        owner_type TEXT NOT NULL CHECK(owner_type IN ('call','task')), owner_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        name TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(session_id,id), UNIQUE(session_id,owner_type,owner_id)
      );
      CREATE TABLE session_turn_attempts (
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>=0), operation TEXT NOT NULL,
        history_revision INTEGER NOT NULL CHECK(history_revision>=0),
        settings_revision INTEGER NOT NULL CHECK(settings_revision>0),
        recovery_snapshot_json TEXT CHECK(recovery_snapshot_json IS NULL OR json_valid(recovery_snapshot_json)),
        status TEXT NOT NULL CHECK(status IN ('running','waiting','cancelling','completed','failed','cancelled','interrupted')),
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,turn_id,attempt_epoch), FOREIGN KEY(session_id,turn_id) REFERENCES session_turns(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,settings_revision) REFERENCES session_settings(session_id,revision) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TABLE session_turn_recovery_boundaries (
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>=0),
        model_run_id TEXT, commit_position INTEGER NOT NULL CHECK(commit_position>=0),
        settings_revision INTEGER NOT NULL CHECK(settings_revision>0), history_revision INTEGER NOT NULL CHECK(history_revision>=0),
        history_digest TEXT NOT NULL, instruction_digest TEXT NOT NULL, tool_catalog_digest TEXT NOT NULL, workspace_digest TEXT NOT NULL,
        compactor_version TEXT NOT NULL, remote_binding_json TEXT CHECK(remote_binding_json IS NULL OR json_valid(remote_binding_json)),
        snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), created_at TEXT NOT NULL,
        PRIMARY KEY(session_id,turn_id),
        FOREIGN KEY(session_id,turn_id,attempt_epoch) REFERENCES session_turn_attempts(session_id,turn_id,attempt_epoch) ON DELETE CASCADE,
        FOREIGN KEY(session_id,model_run_id) REFERENCES session_model_runs(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,commit_position) REFERENCES session_commits(session_id,position) ON DELETE CASCADE
      );
      CREATE TABLE session_context_checkpoints (
        session_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), context_change_id TEXT NOT NULL, covered_turn_id TEXT,
        source_history_revision INTEGER NOT NULL CHECK(source_history_revision>=0), source_history_digest TEXT NOT NULL,
        instruction_digest TEXT NOT NULL, tool_catalog_digest TEXT NOT NULL, workspace_digest TEXT NOT NULL, compactor_version TEXT NOT NULL,
        remote_binding_json TEXT CHECK(remote_binding_json IS NULL OR json_valid(remote_binding_json)),
        state_json TEXT NOT NULL CHECK(json_valid(state_json)), estimated_tokens INTEGER NOT NULL CHECK(estimated_tokens>=0), created_at TEXT NOT NULL,
        PRIMARY KEY(session_id), FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,covered_turn_id) REFERENCES session_turns(session_id,id)
      );
      CREATE TABLE session_turn_plugin_snapshots (
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>=0),
        snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), created_at TEXT NOT NULL,
        PRIMARY KEY(session_id,turn_id),
        FOREIGN KEY(session_id,turn_id,attempt_epoch) REFERENCES session_turn_attempts(session_id,turn_id,attempt_epoch) ON DELETE CASCADE
      );
      CREATE INDEX session_commits_by_id ON session_commits(session_id,commit_id);
      PRAGMA application_id=${APPLICATION_ID};
      PRAGMA user_version=${SCHEMA_VERSION};
      COMMIT;`);
  }

  // Keep creation pending until the first accepted delivery.
  // Never hold an SQL transaction across I/O.
  private readonly deferred = new Map<
    string,
    {
      input: CreateRuntimeSessionInput;
      initialize: () => void;
      host: DraftSession;
    }
  >();

  deferSession(input: CreateRuntimeSessionInput, host: DraftSession, initialize: () => void) {
    this.deferred.set(input.sessionId, { input, host, initialize });
  }

  draft(id: string) {
    return this.deferred.get(id)?.host;
  }

  draftIds() {
    return [...this.deferred.keys()];
  }

  discardEmpty(id: string) {
    return this.deferred.delete(id);
  }

  private insertSession(input: CreateRuntimeSessionInput, initializeLocalSession?: () => void) {
    const at = input.createdAt ?? new Date().toISOString();
    // A fresh physical row identity distinguishes a recreated Session even
    // when an importer supplies the same product id and creation timestamp.
    this.db
      .prepare(`INSERT INTO sessions
          (rowid,id,status,next_commit_position,current_settings_revision,selected_turn_id,created_at,updated_at,ended_at)
          VALUES(random(),?,'new',0,1,NULL,?,?,NULL)`)
      .run(input.sessionId, at, at);
    this.db
      .prepare(`INSERT INTO session_settings
          (session_id,revision,provider_id,model,reasoning_effort,authorization_mode,created_at) VALUES(?,1,?,?,?,?,?)`)
      .run(
        input.sessionId,
        input.settings.providerId,
        input.settings.model,
        input.settings.reasoningEffort ?? null,
        input.settings.authorizationMode,
        at,
      );
    initializeLocalSession?.();
  }

  createSession(input: CreateRuntimeSessionInput, initializeLocalSession?: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT current_settings_revision FROM sessions WHERE id=?")
        .get(input.sessionId);
      if (existing) {
        const settings = this.db
          .prepare(`SELECT provider_id,model,reasoning_effort,authorization_mode FROM session_settings
            WHERE session_id=? AND revision=?`)
          .get(input.sessionId, existing.current_settings_revision);
        const expected = [
          input.settings.providerId,
          input.settings.model,
          input.settings.reasoningEffort ?? null,
          input.settings.authorizationMode,
        ];
        const actual = settings
          ? [settings.provider_id, settings.model, settings.reasoning_effort, settings.authorization_mode]
          : [];
        if (JSON.stringify(actual) !== JSON.stringify(expected))
          throw new Error("Runtime Session identity was reused with different settings");
        this.db.exec("COMMIT");
        return;
      }
      this.insertSession(input, initializeLocalSession);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Resolve durable parent ownership without relying on an in-memory scheduler
   * map. This is the recovery path for locally spawned ChildSessions. */
  delegatedParent(childSessionId: string): { sessionId: string; taskId: string } | null {
    const rows = this.db
      .prepare(
        `SELECT session_id,owner_id FROM session_child_sessions
         WHERE id=? AND owner_type='task' LIMIT 2`,
      )
      .all(childSessionId);
    if (rows.length > 1) throw new Error(`Child Session ${childSessionId} has ambiguous parent ownership`);
    const row = rows[0];
    return row ? { sessionId: String(row.session_id), taskId: String(row.owner_id) } : null;
  }

  /** Deletes one durable Session tree through the connection that owns Runtime
   * persistence. Host projections and attachment bytes are cleaned separately. */
  deleteSessionTree(sessionId: string): string[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ids = this.db
        .prepare(`WITH RECURSIVE tree(id) AS (
          SELECT id FROM sessions WHERE id=?
          UNION
          SELECT child.id FROM session_child_sessions child JOIN tree ON child.session_id=tree.id
        ) SELECT id FROM tree ORDER BY id=? DESC,id`)
        .all(sessionId, sessionId)
        .map((row) => String(row.id));
      if (ids.length > 0) {
        const members = JSON.stringify(ids);
        this.db.prepare("DELETE FROM sessions WHERE id IN (SELECT value FROM json_each(?))").run(members);
      }
      this.db.exec("COMMIT");
      return ids;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  appendSettings(
    sessionId: string,
    expectedRevision: number,
    settings: RuntimeSessionSettings,
    at = new Date().toISOString(),
  ) {
    const draft = this.deferred.get(sessionId);
    if (draft) {
      draft.input = { ...draft.input, settings };
      return { revision: 1, wake: false };
    }
    let withdrawal;
    const revision = expectedRevision + 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.settings(sessionId);
      if (current.revision !== expectedRevision)
        throw new Error(`Runtime settings revision conflict: expected ${expectedRevision}`);
      if (current.authorizationMode !== settings.authorizationMode) {
        const { view } = this.loadProjection(sessionId);
        const commit = SessionCommands.authorizationChange(view, settings.authorizationMode, at);
        if (commit) withdrawal = this.appendLine(sessionId, view.position, commit);
      }
      this.db
        .prepare(`INSERT INTO session_settings
          (session_id,revision,provider_id,model,reasoning_effort,authorization_mode,created_at) VALUES(?,?,?,?,?,?,?)`)
        .run(
          sessionId,
          revision,
          settings.providerId,
          settings.model,
          settings.reasoningEffort ?? null,
          settings.authorizationMode,
          at,
        );
      this.db
        .prepare("UPDATE sessions SET current_settings_revision=?,updated_at=? WHERE id=?")
        .run(revision, at, sessionId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (withdrawal?.type === "committed") {
      withdrawal.publish();
      this.committed.dispatchEvent(new Event(sessionId));
    }
    return { revision, wake: withdrawal?.type === "committed" };
  }

  async load(sessionId: string, beforePosition?: number): Promise<RuntimeSessionRead<SessionView>> {
    return this.loadProjection(sessionId, beforePosition);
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

  contextCheckpoint(sessionId: string): StoredLocalContextCheckpoint | null {
    const row = this.db
      .prepare(`SELECT revision,state_json,source_history_revision,source_history_digest,
        instruction_digest,tool_catalog_digest,workspace_digest,compactor_version
        FROM session_context_checkpoints WHERE session_id=? ORDER BY revision DESC LIMIT 1`)
      .get(sessionId);
    if (!row) return null;
    const stored = JSON.parse(String(row.state_json)) as Record<string, unknown>;
    const state = parseCheckpointState(stored.state);
    if (typeof stored.coveredThroughMessageId !== "string" || !state) return null;
    return {
      revision: Number(row.revision),
      coveredThroughMessageId: stored.coveredThroughMessageId,
      state,
      sourceHistoryRevision: Number(row.source_history_revision),
      sourceHistoryDigest: String(row.source_history_digest),
      instructionDigest: String(row.instruction_digest),
      toolCatalogDigest: String(row.tool_catalog_digest),
      workspaceDigest: String(row.workspace_digest),
      compactorVersion: String(row.compactor_version),
    };
  }

  turnPluginSnapshot(sessionId: string, turnId: string): PersistedTurnPluginSnapshot | null {
    const row = this.db
      .prepare(`SELECT snapshot_json FROM session_turn_plugin_snapshots
        WHERE session_id=? AND turn_id=?`)
      .get(sessionId, turnId);
    return row
      ? normalizePersistedTurnPluginSnapshot(JSON.parse(String(row.snapshot_json)) as PersistedTurnPluginSnapshot)
      : null;
  }

  saveTurnPluginSnapshot(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly attemptEpoch: number;
    readonly snapshot: ResolvedTurnPluginSnapshot;
  }): void {
    const snapshot = toPersistedTurnPluginSnapshot(input.snapshot);
    const saved = this.db
      .prepare(`INSERT INTO session_turn_plugin_snapshots(session_id,turn_id,attempt_epoch,snapshot_json,created_at)
      SELECT session_id,turn_id,attempt_epoch,?,? FROM session_turn_attempts
      WHERE session_id=? AND turn_id=? AND attempt_epoch=? AND status='running'`)
      .run(JSON.stringify(snapshot), new Date().toISOString(), input.sessionId, input.turnId, input.attemptEpoch);
    if (saved.changes !== 1) throw new Error("Runtime plugin snapshot lost physical Turn ownership");
  }

  async appendWithContextCheckpoint(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    input: RuntimeContextCheckpointRecord,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit, { type: "checkpoint", checkpoint: input });
  }

  async dispatchHostOperation(sessionId: string, operation: RuntimeHostOperationRecord) {
    const inserted = this.db
      .prepare(`INSERT INTO session_host_operations(
      session_id,operation_id,input_digest,host_execution_id,host_incarnation,host_capability_digest,state,dispatched_at
    ) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,operation_id) DO NOTHING`)
      .run(
        sessionId,
        operation.operationId,
        operation.inputDigest,
        operation.hostExecutionId,
        operation.hostIncarnation,
        operation.hostCapabilityDigest,
        operation.state,
        operation.dispatchedAt,
      );
    return this.loadHostOperation(sessionId, operation.operationId).then((row) => {
      if (!row) throw new Error("host operation insert was not persisted");
      return { admitted: inserted.changes === 1, operation: row };
    });
  }

  async settleHostOperation(
    sessionId: string,
    operationId: string,
    owner: Pick<RuntimeHostOperationRecord, "hostExecutionId" | "hostIncarnation">,
    settlement: Pick<RuntimeHostOperationRecord, "state" | "output" | "modelOutput" | "error" | "endedAt">,
  ) {
    const updated = this.db
      .prepare(`UPDATE session_host_operations SET
      state=?,output_json=?,model_output_json=?,error_json=?,ended_at=?
      WHERE session_id=? AND operation_id=? AND state='running'
        AND host_execution_id=? AND host_incarnation=?`)
      .run(
        settlement.state,
        settlement.output === undefined ? null : JSON.stringify(settlement.output),
        settlement.modelOutput === undefined ? null : JSON.stringify(settlement.modelOutput),
        settlement.error === undefined ? null : JSON.stringify(settlement.error),
        settlement.endedAt ?? new Date().toISOString(),
        sessionId,
        operationId,
        owner.hostExecutionId,
        owner.hostIncarnation,
      );
    const row = await this.loadHostOperation(sessionId, operationId);
    if (!row) throw new Error(`host operation ${operationId} was not started`);
    if (row.hostExecutionId !== owner.hostExecutionId || row.hostIncarnation !== owner.hostIncarnation) {
      throw new Error("host operation terminal write lost physical owner fencing");
    }
    if (updated.changes === 0 && row.state !== settlement.state) throw new Error("host operation is already terminal");
    return row;
  }

  async loadHostOperation(sessionId: string, operationId: string): Promise<RuntimeHostOperationRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM session_host_operations WHERE session_id=? AND operation_id=?`)
      .get(sessionId, operationId);
    if (!row) return null;
    return {
      operationId: String(row.operation_id),
      inputDigest: String(row.input_digest),
      hostExecutionId: String(row.host_execution_id),
      hostIncarnation: String(row.host_incarnation),
      hostCapabilityDigest: String(row.host_capability_digest),
      state: String(row.state) as RuntimeHostOperationRecord["state"],
      ...(row.output_json == null ? {} : { output: JSON.parse(String(row.output_json)) }),
      ...(row.model_output_json == null ? {} : { modelOutput: JSON.parse(String(row.model_output_json)) }),
      ...(row.error_json == null ? {} : { error: JSON.parse(String(row.error_json)) }),
      dispatchedAt: String(row.dispatched_at),
      ...(row.ended_at == null ? {} : { endedAt: String(row.ended_at) }),
    };
  }

  /** Only a caller holding LocalSessionManager's admission slot can cancel
   * without a live actor. Capture the latest epoch even before its first boundary. */
  requestTurnCancellation(sessionId: string, turnId: string): number {
    const owner = this.db
      .prepare(`UPDATE session_turn_attempts SET status='cancelling'
      WHERE session_id=? AND turn_id=? AND status IN ('waiting','running','interrupted','cancelling')
      AND attempt_epoch=(SELECT MAX(attempt_epoch) FROM session_turn_attempts WHERE session_id=? AND turn_id=?)
      RETURNING attempt_epoch`)
      .get(sessionId, turnId, sessionId, turnId);
    if (!owner) throw new Error("No current Turn attempt to cancel");
    return Number(owner.attempt_epoch);
  }

  settlePhysicalTurnAttempt(
    sessionId: string,
    turnId: string,
    attemptEpoch: number,
    input: {
      readonly status: "waiting" | "interrupted";
      readonly error?: unknown;
    },
  ): void {
    const error =
      input.error === undefined
        ? null
        : JSON.stringify(
            input.error instanceof Error
              ? { code: "DESKTOP_TURN_FAILED", message: input.error.message, name: input.error.name }
              : { code: "DESKTOP_TURN_FAILED", message: String(input.error) },
          );
    const updated = this.db
      .prepare(`UPDATE session_turn_attempts
        SET status=?,error_json=?,ended_at=?
        WHERE session_id=? AND turn_id=? AND attempt_epoch=?
          AND status='running'`)
      .run(input.status, error, new Date().toISOString(), sessionId, turnId, attemptEpoch);
    if (updated.changes !== 1) throw new Error("Runtime Turn attempt settlement lost ownership");
  }

  persistTurnRecoveryBoundary(input: LocalTurnRecoveryBoundary): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const owner = this.db
        .prepare(`SELECT attempt_epoch,status,settings_revision FROM session_turn_attempts
          WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch DESC LIMIT 1`)
        .get(input.sessionId, input.turnId);
      if (!owner || Number(owner.attempt_epoch) !== input.attemptEpoch || owner.status !== "running") {
        throw new Error("Runtime recovery boundary lost physical Turn ownership");
      }
      const commitPosition = input.historyRevision - 1;
      if (commitPosition < 0) throw new Error("Runtime recovery boundary requires a committed Session state");
      this.db
        .prepare(`INSERT INTO session_turn_recovery_boundaries(
          session_id,turn_id,attempt_epoch,model_run_id,commit_position,settings_revision,
          history_revision,history_digest,instruction_digest,tool_catalog_digest,workspace_digest,
          compactor_version,remote_binding_json,snapshot_json,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session_id,turn_id) DO UPDATE SET
          attempt_epoch=excluded.attempt_epoch,model_run_id=excluded.model_run_id,commit_position=excluded.commit_position,settings_revision=excluded.settings_revision,
          history_revision=excluded.history_revision,history_digest=excluded.history_digest,instruction_digest=excluded.instruction_digest,tool_catalog_digest=excluded.tool_catalog_digest,workspace_digest=excluded.workspace_digest,
          compactor_version=excluded.compactor_version,remote_binding_json=excluded.remote_binding_json,snapshot_json=excluded.snapshot_json,created_at=excluded.created_at`)
        .run(
          input.sessionId,
          input.turnId,
          input.attemptEpoch,
          input.modelRunId,
          commitPosition,
          input.settingsRevision,
          input.historyRevision,
          input.historyDigest,
          input.instructionDigest,
          input.toolCatalogDigest,
          input.workspaceDigest,
          input.compactorVersion,
          input.remoteBinding == null ? null : JSON.stringify(input.remoteBinding),
          JSON.stringify(input.snapshot),
          new Date().toISOString(),
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  latestTurnRecoveryBoundary(sessionId: string, turnId: string): LocalTurnRecoveryBoundary | null {
    const row = this.db
      .prepare(`SELECT * FROM session_turn_recovery_boundaries
        WHERE session_id=? AND turn_id=?`)
      .get(sessionId, turnId);
    return row ? this.recoveryBoundary(row) : null;
  }

  private recoveryBoundary(row: Record<string, unknown>): LocalTurnRecoveryBoundary {
    return {
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      attemptEpoch: Number(row.attempt_epoch),
      settingsRevision: Number(row.settings_revision),
      modelRunId: row.model_run_id == null ? null : String(row.model_run_id),
      historyRevision: Number(row.history_revision),
      historyDigest: String(row.history_digest),
      instructionDigest: String(row.instruction_digest),
      toolCatalogDigest: String(row.tool_catalog_digest),
      workspaceDigest: String(row.workspace_digest),
      compactorVersion: String(row.compactor_version),
      remoteBinding: row.remote_binding_json == null ? null : (JSON.parse(String(row.remote_binding_json)) as string),
      snapshot: JSON.parse(String(row.snapshot_json)) as PersistedTurnRecoverySnapshot,
    };
  }

  /** Fence the crashed Local writer and install one replacement physical
   * owner. Logical recovery re-enters the shared SessionExecution. */
  claimRecoveryAttempt(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly startedAt: string;
  }): RecoveryClaim<number, { readonly boundary: TurnRecovery<number> }> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(`SELECT a.attempt_epoch AS epoch,a.status,a.error_json,a.settings_revision,t.status AS turn_status,s.next_commit_position
        FROM session_turn_attempts a JOIN session_turns t ON t.session_id=a.session_id AND t.id=a.turn_id JOIN sessions s ON s.id=a.session_id
        WHERE a.session_id=? AND a.turn_id=? ORDER BY a.attempt_epoch DESC LIMIT 1`)
        .get(input.sessionId, input.turnId);
      if (!row) throw new Error("Turn has no physical owner");
      if (row.turn_status !== "running") {
        this.db.exec("COMMIT");
        return { state: "stable" };
      }
      const previous = Number(row.epoch);
      const boundary = this.latestTurnRecoveryBoundary(input.sessionId, input.turnId);
      const admitted = boundary
        ? undefined
        : this.db
            .prepare(
              "SELECT recovery_snapshot_json FROM session_turn_attempts WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch LIMIT 1",
            )
            .get(input.sessionId, input.turnId);
      const interruptionCount = this.db
        .prepare(`SELECT COUNT(*) AS value FROM session_turn_attempts
          WHERE session_id=? AND turn_id=? AND status='interrupted'`)
        .get(input.sessionId, input.turnId);
      const classification = SessionRecovery.classify({
        sessionId: input.sessionId,
        attemptEpoch: previous,
        settingsRevision: Number(row.settings_revision),
        historyRevision: Number(row.next_commit_position),
        admission: admitted?.recovery_snapshot_json
          ? (JSON.parse(String(admitted.recovery_snapshot_json)) as PersistedTurnRecoverySnapshot)
          : null,
        boundary,
        status: String(row.status),
        interruptedAttempts: Number(interruptionCount?.value ?? 0),
        previousError: row.error_json ? JSON.parse(String(row.error_json)) : null,
        turnId: input.turnId,
        view: row.status === "waiting" ? this.loadProjection(input.sessionId).view : undefined,
      });
      if (classification.state === "stable") {
        this.db.exec("COMMIT");
        return classification;
      }
      if (classification.state === "interrupted") {
        const { settlement } = classification;
        const reason =
          settlement.status === "failed"
            ? settlement.error
            : { code: "RECOVERY_CANCELLED", message: settlement.reason };
        this.db
          .prepare(`UPDATE session_turn_attempts SET status='interrupted',ended_at=?,error_json=?
          WHERE session_id=? AND turn_id=? AND attempt_epoch=?`)
          .run(input.startedAt, JSON.stringify(reason), input.sessionId, input.turnId, previous);
        this.db.exec("COMMIT");
        return { ...classification, token: previous };
      }
      const recovered = classification.boundary;
      this.db
        .prepare(`UPDATE session_turn_attempts SET status='interrupted',ended_at=?,
          error_json=? WHERE session_id=? AND turn_id=? AND attempt_epoch=?
          AND status='running'`)
        .run(
          input.startedAt,
          JSON.stringify({ code: "ATTEMPT_INTERRUPTED", message: "Local process restarted" }),
          input.sessionId,
          input.turnId,
          previous,
        );
      const attemptEpoch = previous + 1;
      this.db
        .prepare(`INSERT INTO session_turn_attempts
          (session_id,turn_id,attempt_epoch,operation,history_revision,settings_revision,status,started_at)
          VALUES(?,?,?,'recovery',?,?,'running',?)`)
        .run(
          input.sessionId,
          input.turnId,
          attemptEpoch,
          recovered.historyRevision,
          recovered.settingsRevision,
          input.startedAt,
        );
      this.db.exec("COMMIT");
      return { state: "claimed", token: attemptEpoch, boundary: recovered };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async appendTransaction(
    sessionId: string,
    expectedPosition: number,
    submitted: RuntimeSessionCommit,
    turnAttempt?: RuntimeCommitGuard,
  ): Promise<AppendCommitResult<SessionView>> {
    const delivery = turnAttempt?.type === "write" ? turnAttempt.delivery : undefined;
    this.db.exec("BEGIN IMMEDIATE");
    let source, mailbox;
    const draft = this.deferred.get(sessionId);
    try {
      if (draft) {
        if (turnAttempt?.type !== "start") throw new Error("尚无已提交的消息");
        this.insertSession(draft.input, draft.initialize);
      }
      source = this.appendLine(sessionId, expectedPosition, submitted, turnAttempt);
      if (delivery) {
        mailbox = this.appendLine(delivery.sessionId, delivery.expectedPosition, delivery.commit);
        if (mailbox.type !== "committed" || source.type !== "committed")
          throw new Error("Mailbox receipt conflicts with committed delivery");
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (draft) this.deferred.delete(sessionId);
    if (source.type === "already-committed") return { type: source.type, projection: this.loadProjection(sessionId) };
    const projection = source.publish();
    if (mailbox && delivery) {
      mailbox.publish();
      this.committed.dispatchEvent(new Event(delivery.sessionId));
    }
    this.committed.dispatchEvent(new Event(sessionId));
    return { type: "committed", projection };
  }

  private countRunningAgents(sessionId: string) {
    const root = this.db
      .prepare(`WITH RECURSIVE ancestors(id) AS (
      SELECT ? UNION SELECT c.session_id FROM session_child_sessions c JOIN ancestors a ON c.id=a.id WHERE c.owner_type='task'
    ) SELECT id FROM ancestors a WHERE NOT EXISTS (
      SELECT 1 FROM session_child_sessions c WHERE c.id=a.id AND c.owner_type='task'
    )`)
      .get(sessionId);
    if (!root) throw new Error("Agent tree has no root");
    const row = this.db
      .prepare(`WITH RECURSIVE tree(id) AS (
      SELECT ? UNION SELECT c.id FROM session_child_sessions c JOIN tree ON c.session_id=tree.id WHERE c.owner_type='task'
    ) SELECT count(*) AS active FROM session_tasks t JOIN tree ON tree.id=t.session_id
      WHERE t.kind='agent' AND t.status='running'`)
      .get(root.id)!;
    return Number(row.active);
  }

  private appendLine(
    sessionId: string,
    expectedPosition: number,
    submitted: RuntimeSessionCommit,
    turnAttempt?: RuntimeCommitGuard,
  ) {
    const commit = prepareJournalCommit(submitted);
    const duplicate = this.db
      .prepare("SELECT digest FROM session_commits WHERE session_id=? AND commit_id=?")
      .get(sessionId, commit.commitId);
    if (duplicate?.digest === commit.digest) {
      return { type: "already-committed" as const };
    }
    const session = this.db
      .prepare("SELECT next_commit_position, CAST(rowid AS TEXT) AS incarnation FROM sessions WHERE id=?")
      .get(sessionId);
    if (!session) throw new Error(`Runtime Session ${sessionId} does not exist`);
    const position = Number(session.next_commit_position);
    if (position !== expectedPosition)
      throw new RuntimeSessionPositionConflictError(sessionId, expectedPosition, position);
    if (duplicate) throw new Error("Runtime Session commit identity conflict");
    if (turnAttempt?.type === "write") {
      const owner = this.db
        .prepare(`SELECT attempt_epoch,status FROM session_turn_attempts
            WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch DESC LIMIT 1`)
        .get(sessionId, turnAttempt.ownership.turnId);
      if (!owner || Number(owner.attempt_epoch) !== turnAttempt.ownership.attemptEpoch || owner.status !== "running") {
        throw new Error("Runtime semantic write lost physical Turn ownership");
      }
    }
    if (turnAttempt?.type === "interrupted") {
      const owner = this.db
        .prepare(`SELECT attempt_epoch,status FROM session_turn_attempts
            WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch DESC LIMIT 1`)
        .get(sessionId, turnAttempt.ownership.turnId);
      if (
        !owner ||
        Number(owner.attempt_epoch) !== turnAttempt.ownership.attemptEpoch ||
        String(owner.status) !== "interrupted"
      ) {
        throw new RuntimeTurnAttemptOwnershipConflictError(
          sessionId,
          turnAttempt.ownership,
          "interrupted-terminalization",
        );
      }
    }
    const context = SessionProjectionContext.open(this, sessionId);
    const incarnation = String(session.incarnation);
    const previous = this.readView(context, incarnation, position);
    const { view, tables, admissionOwner, agentAdmission, closedPrograms } = projectSessionCommit(
      sessionId,
      previous,
      commit.line,
      turnAttempt?.type === "checkpoint" ? turnAttempt.checkpoint : undefined,
    );
    if (agentAdmission) {
      // BEGIN IMMEDIATE serializes writers across local clients.
      agentAdmission(this.countRunningAgents(sessionId));
    }
    if (admissionOwner) {
      const owner = this.db
        .prepare(
          "SELECT attempt_epoch,status FROM session_turn_attempts WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch DESC LIMIT 1",
        )
        .get(sessionId, admissionOwner.turnId);
      admissionOwner.assertCurrent(
        owner && {
          status: String(owner.status),
          attemptEpoch: Number(owner.attempt_epoch),
          live: owner.status === "running",
        },
      );
    }
    this.db
      .prepare(
        `INSERT INTO session_commits(session_id,position,commit_id,digest,line_json,committed_at) VALUES(?,?,?,?,?,?)`,
      )
      .run(sessionId, position, commit.commitId, commit.digest, JSON.stringify(commit.line), commit.line.at);
    this.writeProjection(sessionId, tables, commit.line.at);
    if (commit.programCursor) {
      const cursor = commit.programCursor;
      this.db
        .prepare(`INSERT INTO session_program_cursors(session_id,call_id,state_json) VALUES(?,?,?)
          ON CONFLICT(session_id,call_id) DO UPDATE SET state_json=excluded.state_json`)
        .run(sessionId, cursor.callId, JSON.stringify(cursor));
    }
    for (const callId of closedPrograms)
      this.db.prepare("DELETE FROM session_program_cursors WHERE session_id=? AND call_id=?").run(sessionId, callId);
    if (turnAttempt?.type === "start") {
      const attempt = turnAttempt.attempt;
      this.db
        .prepare(`INSERT INTO session_turn_attempts
            (session_id,turn_id,attempt_epoch,operation,history_revision,settings_revision,recovery_snapshot_json,status,started_at)
            VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(
          sessionId,
          attempt.turnId,
          attempt.attemptEpoch,
          attempt.operation,
          attempt.historyRevision,
          attempt.settingsRevision,
          attempt.recoverySnapshot ? JSON.stringify(attempt.recoverySnapshot) : null,
          attempt.status,
          attempt.startedAt,
        );
    } else if (turnAttempt?.type === "settle") {
      const settlement = turnAttempt.settlement;
      const updated = this.db
        .prepare(`UPDATE session_turn_attempts
            SET status=?,error_json=?,ended_at=?
            WHERE session_id=? AND turn_id=? AND attempt_epoch=?
              AND (status='running' OR (status='cancelling' AND ?='cancelled'))
              AND attempt_epoch = (SELECT MAX(attempt_epoch) FROM session_turn_attempts WHERE session_id=? AND turn_id=?)`)
        .run(
          settlement.status,
          settlement.error === undefined ? null : JSON.stringify(settlement.error),
          settlement.endedAt,
          sessionId,
          settlement.turnId,
          settlement.attemptEpoch,
          settlement.status,
          sessionId,
          settlement.turnId,
        );
      if (updated.changes !== 1)
        throw new RuntimeTurnAttemptOwnershipConflictError(sessionId, settlement, "active-write");
    } else if (turnAttempt?.type === "checkpoint") {
      const { binding, changeId, checkpoint, coveredTurnId } = turnAttempt.checkpoint;
      const owner = this.db
        .prepare(`SELECT attempt_epoch,status FROM session_turn_attempts
            WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch DESC LIMIT 1`)
        .get(sessionId, turnAttempt.checkpoint.turnId);
      if (
        !owner ||
        Number(owner.attempt_epoch) !== turnAttempt.checkpoint.turnAttemptEpoch ||
        owner.status !== "running"
      ) {
        throw new Error("Runtime context checkpoint lost physical Turn ownership");
      }
      const nextRevision = (checkpoint.expectedRevision ?? 0) + 1;
      const values = [
        nextRevision,
        changeId,
        coveredTurnId,
        binding.sourceHistoryRevision,
        binding.sourceHistoryDigest,
        binding.instructionDigest,
        binding.toolCatalogDigest,
        binding.workspaceDigest,
        binding.compactorVersion,
        JSON.stringify({
          coveredThroughMessageId: checkpoint.coveredThroughMessageId,
          state: checkpoint.state,
        }),
        checkpoint.estimatedTokens,
        commit.line.at,
        sessionId,
      ] as const;
      if (checkpoint.expectedRevision == null) {
        this.db
          .prepare(`INSERT INTO session_context_checkpoints
              (revision,context_change_id,covered_turn_id,source_history_revision,source_history_digest,
               instruction_digest,tool_catalog_digest,workspace_digest,compactor_version,remote_binding_json,
               state_json,estimated_tokens,created_at,session_id)
              VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?,?,?)`)
          .run(...values);
      } else {
        const updated = this.db
          .prepare(`UPDATE session_context_checkpoints SET
              revision=?,context_change_id=?,covered_turn_id=?,source_history_revision=?,source_history_digest=?,
              instruction_digest=?,tool_catalog_digest=?,workspace_digest=?,compactor_version=?,remote_binding_json=NULL,
              state_json=?,estimated_tokens=?,created_at=? WHERE session_id=? AND revision=?`)
          .run(...values, checkpoint.expectedRevision);
        if (updated.changes !== 1) throw new Error("local context checkpoint revision conflict");
      }
    }
    return { type: "committed" as const, publish: () => context.publish(incarnation, view) };
  }

  settings(id: string, revision?: number): RuntimeSessionSettings & { revision: number } {
    const draft = this.deferred.get(id);
    if (draft && (revision === undefined || revision === 1)) return { ...draft.input.settings, revision: 1 };
    const row =
      revision === undefined
        ? this.db
            .prepare(`SELECT s.current_settings_revision AS revision,x.provider_id,x.model,x.reasoning_effort,x.authorization_mode
          FROM sessions s JOIN session_settings x ON x.session_id=s.id AND x.revision=s.current_settings_revision WHERE s.id=?`)
            .get(id)
        : this.db
            .prepare(
              `SELECT revision,provider_id,model,reasoning_effort,authorization_mode FROM session_settings WHERE session_id=? AND revision=?`,
            )
            .get(id, revision);
    if (!row) throw new Error(`Runtime Session ${id} does not exist`);
    return {
      revision: Number(row.revision),
      providerId: String(row.provider_id),
      model: String(row.model),
      reasoningEffort: row.reasoning_effort == null ? null : String(row.reasoning_effort),
      authorizationMode: row.authorization_mode as RuntimeSessionSettings["authorizationMode"],
    };
  }

  loadProjection(sessionId: string, beforePosition?: number): RuntimeSessionRead<SessionView> {
    const context = SessionProjectionContext.open(this, sessionId);
    if (this.deferred.has(sessionId)) {
      return {
        sessionId,
        position: 0,
        currentSettingsRevision: 1,
        view: context.prefix(sessionId, 0, beforePosition ?? 0),
      };
    }
    const read = () => {
      const session = this.db
        .prepare(
          "SELECT next_commit_position, current_settings_revision, CAST(rowid AS TEXT) AS incarnation FROM sessions WHERE id=?",
        )
        .get(sessionId);
      if (!session) throw new Error(`Runtime Session ${sessionId} does not exist`);
      const incarnation = String(session.incarnation);
      const view = this.readView(context, incarnation, Number(session.next_commit_position), beforePosition);
      return {
        ...context.publish(incarnation, view),
        currentSettingsRevision: Number(session.current_settings_revision),
      };
    };
    if (this.db.isTransaction) return read();
    this.db.exec("BEGIN");
    try {
      const projection = read();
      this.db.exec("COMMIT");
      return projection;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private readView(context: SessionProjectionContext, incarnation: string, head: number, position = head) {
    const prefix = context.prefix(incarnation, head, position);
    if (prefix.position === position) return prefix;
    const rows = this.db
      .prepare(
        "SELECT position,digest,line_json FROM session_commits WHERE session_id=? AND position>=? AND position<? ORDER BY position",
      )
      .all(context.sessionId, prefix.position, position);
    return replaySessionCommits(
      context.sessionId,
      prefix,
      rows.map((row) => ({
        position: Number(row.position),
        digest: String(row.digest),
        line_json: JSON.parse(String(row.line_json)) as RuntimeSessionCommit["line"],
      })),
      position,
    );
  }

  private sqliteValue(column: string, value: RuntimePersistenceValue): SqlValue {
    if (value === null) return value;
    if (isRuntimePersistenceJsonColumn(column)) return JSON.stringify(value);
    if (typeof value === "string" || typeof value === "number") return value;
    if (typeof value === "boolean") return value ? 1 : 0;
    throw new Error(`Runtime persistence column ${column} is not JSON`);
  }

  private sqliteRecord(record: RuntimePersistenceRecord): Record<string, SqlValue> {
    return Object.fromEntries(
      Object.entries(record).map(([column, value]) => [column, this.sqliteValue(column, value)]),
    );
  }

  private upsert(table: string, primaryKey: readonly string[], row: Record<string, SqlValue>): void {
    const columns = Object.keys(row);
    const updates = columns.filter((column) => !primaryKey.includes(column));
    const statement = `INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})
      ON CONFLICT(${primaryKey.join(",")}) DO UPDATE SET ${updates.map((column) => `${column}=excluded.${column}`).join(",")}`;
    this.db.prepare(statement).run(...columns.map((column) => row[column]!));
  }

  private writeProjection(
    sessionId: string,
    tables: readonly RuntimeSessionPersistenceTableProjection[],
    at: string,
  ): void {
    for (const projection of tables) {
      for (const source of projection.records) {
        const record = this.sqliteRecord(source);
        if (projection.table === "sessions") {
          const current = this.db
            .prepare("SELECT current_settings_revision,created_at FROM sessions WHERE id=?")
            .get(sessionId);
          if (!current) throw new Error(`Runtime Session ${sessionId} does not exist`);
          record.current_settings_revision = Number(current.current_settings_revision);
          record.created_at = String(current.created_at);
          record.updated_at = at;
        }
        this.upsert(projection.table, projection.primaryKey, record);
      }
    }
  }

  close(): void {
    this.db.close();
  }
}
