import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  prepareJournalCommit,
  SessionRecovery,
  type RecoveryClaim,
  SessionProjectionContext,
  replaySessionCommits,
  emptySessionView,
  isRuntimePersistenceJsonColumn,
  parseCheckpointState,
  normalizePersistedTurnPluginSnapshot,
  toPersistedTurnPluginSnapshot,
  projectSessionCommit,
  type RuntimeSessionPersistenceTableProjection,
  type AppendCommitResult,
  type RuntimePersistenceRecord,
  type RuntimePersistenceValue,
  type RuntimeSessionCommit,
  type RuntimeSessionStore,
  type RuntimeSessionProjection,
  RuntimeSessionPositionConflictError,
  RuntimeTurnAttemptOwnershipConflictError,
  RUNTIME_SESSION_COMMIT_RESCAN_MS,
  type CreateRuntimeSessionInput,
  type RuntimeSessionSettings,
  type RuntimeContextCheckpoint,
  type RuntimeContextCheckpointBinding,
  type RuntimeContextCheckpointRecord,
  type RuntimeHostOperationRecord,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptOwnership,
  type RuntimeTurnAttemptSettlement,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type ResolvedTurnPluginSnapshot,
  type SessionView,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  sessionModelHistoryDigest,
} from "@repo/agent-runtime";

const SCHEMA_VERSION = 8;
const APPLICATION_ID = 0x52545632;
const DATABASE_NAME = "runtime-v3.sqlite";

type SqlValue = string | number | bigint | Uint8Array | null;

export interface StoredLocalContextCheckpoint extends RuntimeContextCheckpoint, RuntimeContextCheckpointBinding {}

export interface LocalTurnRecoveryBoundary extends RuntimeContextCheckpointBinding {
  readonly sessionId: string;
  readonly turnId: string;
  readonly attemptEpoch: number;
  readonly stepIndex: number;
  readonly settingsRevision: number;
  readonly modelRunId: string | null;
  readonly historyRevision: number;
  readonly snapshot: PersistedTurnRecoverySnapshot;
  readonly provisional?: true;
}

/** Greenfield SQLite implementation of the shared Runtime Session journal. */
export class LocalJournal implements RuntimeSessionStore<SessionView> {
  readonly databasePath: string;
  private readonly db: DatabaseSync;
  private readonly committed = new EventTarget();

  async *subscribe(sessionId: string, fromPosition: number, signal?: AbortSignal) {
    const read = this.db.prepare(
      "SELECT position,line_json FROM session_commits WHERE session_id=? AND position>=? ORDER BY position LIMIT 64",
    );
    let position = fromPosition;
    let notify: (() => void) | undefined;
    const wake = () => notify?.();
    this.committed.addEventListener(sessionId, wake);
    signal?.addEventListener("abort", wake);
    try {
      while (!signal?.aborted) {
        const changed = new Promise<void>((resolve) => {
          notify = resolve;
        });
        const rows = read.all(sessionId, position);
        for (const row of rows) {
          if (signal?.aborted) return;
          position = Number(row.position) + 1;
          yield JSON.parse(String(row.line_json)) as RuntimeSessionCommit["line"];
        }
        if (rows.length < 64 && !signal?.aborted) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const rescan = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, RUNTIME_SESSION_COMMIT_RESCAN_MS);
          });
          await Promise.race([changed, rescan]);
          if (timer) clearTimeout(timer);
        }
      }
    } finally {
      this.committed.removeEventListener(sessionId, wake);
      signal?.removeEventListener("abort", wake);
    }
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
  }

  private installSchema(): void {
    this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE sessions (
        id TEXT NOT NULL PRIMARY KEY,
        status TEXT NOT NULL CHECK(status IN ('new','open','ended')),
        next_commit_position INTEGER NOT NULL CHECK(next_commit_position>=0),
        current_settings_revision INTEGER NOT NULL CHECK(current_settings_revision>0),
        selected_turn_id TEXT,
        session_json TEXT NOT NULL CHECK(json_valid(session_json)),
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
      CREATE TABLE session_deliveries (
        id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        consumed_position INTEGER, consumed_index INTEGER, closed_position INTEGER, closed_index INTEGER,
        principal_json TEXT CHECK(principal_json IS NULL OR json_valid(principal_json)), request_digest TEXT,
        source_json TEXT CHECK(source_json IS NULL OR json_valid(source_json)),
        status TEXT NOT NULL CHECK(status IN ('admitted','consumed','settled')), turn_id TEXT,
        parts_json TEXT CHECK(parts_json IS NULL OR json_valid(parts_json)), history_json TEXT CHECK(history_json IS NULL OR json_valid(history_json)),
        outcome TEXT, reason TEXT, started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,id), FOREIGN KEY(session_id,turn_id) REFERENCES session_turns(session_id,id) DEFERRABLE INITIALLY DEFERRED,
        CHECK((consumed_position IS NULL)=(consumed_index IS NULL)), CHECK((closed_position IS NULL)=(closed_index IS NULL)),
        CHECK(consumed_position IS NULL OR consumed_position>=introduced_position), CHECK(closed_position IS NULL OR closed_position>=introduced_position),
        CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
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
      CREATE TABLE session_content_parts (
        id TEXT NOT NULL, session_id TEXT NOT NULL, model_run_id TEXT, turn_id TEXT, ordinal INTEGER,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        kind TEXT NOT NULL, phase TEXT NOT NULL, value_json TEXT CHECK(value_json IS NULL OR json_valid(value_json)),
        value_ref_json TEXT CHECK(value_ref_json IS NULL OR json_valid(value_ref_json)),
        provider_options_json TEXT CHECK(provider_options_json IS NULL OR json_valid(provider_options_json)),
        interrupted INTEGER NOT NULL CHECK(interrupted IN (0,1)),
        media_type TEXT, fallback_text TEXT, created_at TEXT NOT NULL, PRIMARY KEY(session_id,id),
        FOREIGN KEY(session_id,model_run_id) REFERENCES session_model_runs(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,turn_id) REFERENCES session_turns(session_id,id) ON DELETE CASCADE,
        UNIQUE(session_id,model_run_id,ordinal), CHECK((model_run_id IS NULL)!=(turn_id IS NULL)),
        CHECK((model_run_id IS NULL)=(ordinal IS NULL))
      );
      CREATE TABLE session_calls (
        id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        owner_type TEXT NOT NULL CHECK(owner_type IN ('model_run','call','turn')), owner_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, ordinal INTEGER NOT NULL CHECK(ordinal>=0),
        capability_json TEXT NOT NULL CHECK(json_valid(capability_json)), input_json TEXT CHECK(input_json IS NULL OR json_valid(input_json)),
        input_ref_json TEXT CHECK(input_ref_json IS NULL OR json_valid(input_ref_json)),
        input_schema_json TEXT CHECK(input_schema_json IS NULL OR json_valid(input_schema_json)),
        input_digest TEXT NOT NULL, catalog_revision TEXT NOT NULL,
        execution_owner TEXT NOT NULL CHECK(execution_owner IN ('runtime','client','provider')),
        provider_options_json TEXT CHECK(provider_options_json IS NULL OR json_valid(provider_options_json)),
        input_error_json TEXT CHECK(input_error_json IS NULL OR json_valid(input_error_json)), status TEXT NOT NULL CHECK(status IN ('requested','running','settled')),
        cleared_by_json TEXT CHECK(cleared_by_json IS NULL OR json_valid(cleared_by_json)), task_id TEXT, outcome TEXT, terminal_attempt_id TEXT,
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), reason TEXT,
        cause_json TEXT CHECK(cause_json IS NULL OR json_valid(cause_json)), label TEXT, usage_json TEXT CHECK(usage_json IS NULL OR json_valid(usage_json)),
        started_at TEXT NOT NULL, ended_at TEXT, PRIMARY KEY(session_id,id),
        FOREIGN KEY(session_id,turn_id) REFERENCES session_turns(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,terminal_attempt_id) REFERENCES session_execution_attempts(session_id,id) DEFERRABLE INITIALLY DEFERRED,
        UNIQUE(session_id,owner_type,owner_id,ordinal),
        CHECK((closed_position IS NULL)=(closed_index IS NULL)), CHECK(closed_position IS NULL OR closed_position>=introduced_position),
        CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE TABLE session_call_results (
        session_id TEXT NOT NULL, call_id TEXT NOT NULL, terminal_attempt_id TEXT,
        outcome TEXT NOT NULL CHECK(outcome IN ('completed','failed','rejected','interrupted','abandoned')),
        output_json TEXT CHECK(output_json IS NULL OR json_valid(output_json)), output_ref_json TEXT CHECK(output_ref_json IS NULL OR json_valid(output_ref_json)),
        model_output_json TEXT CHECK(model_output_json IS NULL OR json_valid(model_output_json)),
        model_output_ref_json TEXT CHECK(model_output_ref_json IS NULL OR json_valid(model_output_ref_json)),
        provider_options_json TEXT CHECK(provider_options_json IS NULL OR json_valid(provider_options_json)),
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), settled_position INTEGER NOT NULL CHECK(settled_position>=0),
        settled_index INTEGER NOT NULL CHECK(settled_index>=0), settled_at TEXT NOT NULL, PRIMARY KEY(session_id,call_id),
        FOREIGN KEY(session_id,call_id) REFERENCES session_calls(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,terminal_attempt_id) REFERENCES session_execution_attempts(session_id,id)
      );
      CREATE TABLE session_execution_attempts (
        id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, call_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, ordinal INTEGER NOT NULL CHECK(ordinal>0), turn_attempt_epoch INTEGER NOT NULL CHECK(turn_attempt_epoch>=0),
        action_digest TEXT NOT NULL, authority_digest TEXT NOT NULL, policy_revision TEXT NOT NULL,
        clearance_interaction_id TEXT, sandbox_profile TEXT NOT NULL,
        workspace_generation TEXT NOT NULL, plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
        host_capability_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('prepared','running','settled')), outcome TEXT,
        output_json TEXT CHECK(output_json IS NULL OR json_valid(output_json)), output_ref_json TEXT CHECK(output_ref_json IS NULL OR json_valid(output_ref_json)),
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), violation_json TEXT CHECK(violation_json IS NULL OR json_valid(violation_json)),
        required_authority_digest TEXT, started_at TEXT NOT NULL, ended_at TEXT, PRIMARY KEY(session_id,id),
        FOREIGN KEY(session_id,call_id) REFERENCES session_calls(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,clearance_interaction_id) REFERENCES session_interactions(session_id,id), UNIQUE(session_id,call_id,ordinal),
        CHECK((closed_position IS NULL)=(closed_index IS NULL)), CHECK(closed_position IS NULL OR closed_position>=introduced_position),
        CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE TABLE session_effects (
        id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, call_id TEXT NOT NULL, execution_attempt_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, operation_id TEXT NOT NULL,
        effect_class TEXT NOT NULL CHECK(effect_class IN ('read','write','destructive','unknown')), input_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('claimed','dispatched','settled')),
        host_execution_id TEXT, host_incarnation TEXT, host_capability_digest TEXT,
        dispatched_position INTEGER, dispatched_index INTEGER, dispatched_at TEXT,
        outcome TEXT, external_ref TEXT,
        result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)), error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
        started_at TEXT NOT NULL, ended_at TEXT, PRIMARY KEY(session_id,id),
        FOREIGN KEY(session_id,call_id) REFERENCES session_calls(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,execution_attempt_id) REFERENCES session_execution_attempts(session_id,id), UNIQUE(session_id,operation_id),
        CHECK((closed_position IS NULL)=(closed_index IS NULL)), CHECK(closed_position IS NULL OR closed_position>=introduced_position),
        CHECK((dispatched_position IS NULL)=(dispatched_index IS NULL)),
        CHECK(((status='claimed' OR (status = 'settled' AND outcome <> 'completed')) AND host_execution_id IS NULL AND host_incarnation IS NULL AND host_capability_digest IS NULL AND dispatched_position IS NULL AND dispatched_at IS NULL) OR (status <> 'claimed' AND host_execution_id IS NOT NULL AND host_incarnation IS NOT NULL AND host_capability_digest IS NOT NULL AND dispatched_position IS NOT NULL AND dispatched_at IS NOT NULL)),
        CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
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
      CREATE TABLE session_interactions (
        id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, subject_type TEXT NOT NULL CHECK(subject_type IN ('call','turn','task','response')), subject_id TEXT NOT NULL,
        subject_revision INTEGER NOT NULL CHECK(subject_revision>=0), request_json TEXT NOT NULL CHECK(json_valid(request_json)),
        approval_binding_json TEXT CHECK(approval_binding_json IS NULL OR json_valid(approval_binding_json)),
        approval_plan_json TEXT CHECK(approval_plan_json IS NULL OR json_valid(approval_plan_json)),
        permission_binding_json TEXT CHECK(permission_binding_json IS NULL OR json_valid(permission_binding_json)), expires_at TEXT,
        origin_json TEXT CHECK(origin_json IS NULL OR json_valid(origin_json)), audience_json TEXT CHECK(audience_json IS NULL OR json_valid(audience_json)),
        status TEXT NOT NULL CHECK(status IN ('open','settled')), outcome TEXT, reason TEXT,
        cause_json TEXT CHECK(cause_json IS NULL OR json_valid(cause_json)), response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json)),
        started_at TEXT NOT NULL, ended_at TEXT, PRIMARY KEY(session_id,id),
        FOREIGN KEY(session_id,turn_id) REFERENCES session_turns(session_id,id) ON DELETE CASCADE,
        CHECK((closed_position IS NULL)=(closed_index IS NULL)), CHECK(closed_position IS NULL OR closed_position>=introduced_position),
        CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE TABLE session_responses (
        id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, interaction_id TEXT NOT NULL, delivery_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, subject_revision INTEGER NOT NULL CHECK(subject_revision>=0), idempotency_key TEXT NOT NULL,
        value_digest TEXT NOT NULL, value_json TEXT CHECK(value_json IS NULL OR json_valid(value_json)),
        review_decision_json TEXT CHECK(review_decision_json IS NULL OR json_valid(review_decision_json)),
        status TEXT NOT NULL CHECK(status IN ('submitted','admitted','settled')), outcome TEXT, reason TEXT, started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,id), FOREIGN KEY(session_id,interaction_id) REFERENCES session_interactions(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,delivery_id) REFERENCES session_deliveries(session_id,id), UNIQUE(session_id,interaction_id,idempotency_key),
        CHECK((closed_position IS NULL)=(closed_index IS NULL)), CHECK(closed_position IS NULL OR closed_position>=introduced_position),
        CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE TABLE session_permission_grants (
        id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, source_call_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, scope TEXT NOT NULL CHECK(scope IN ('turn','session')),
        authority_json TEXT NOT NULL CHECK(json_valid(authority_json)), authority_digest TEXT NOT NULL, policy_revision TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','revoked')), expires_at TEXT, reason TEXT, started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,id), FOREIGN KEY(session_id,source_call_id) REFERENCES session_calls(session_id,id) ON DELETE CASCADE,
        UNIQUE(session_id,source_call_id), CHECK((closed_position IS NULL)=(closed_index IS NULL)),
        CHECK(closed_position IS NULL OR closed_position>=introduced_position), CHECK(status!='revoked' OR closed_position IS NOT NULL)
      );
      CREATE TABLE session_approval_grants (
        id TEXT NOT NULL, session_id TEXT NOT NULL, source_interaction_id TEXT NOT NULL, source_response_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER,
        cache_key_json TEXT NOT NULL CHECK(json_valid(cache_key_json)), cache_key_digest TEXT NOT NULL, policy_revision TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','revoked')), expires_at TEXT, reason TEXT, started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,id), FOREIGN KEY(session_id,source_interaction_id) REFERENCES session_interactions(session_id,id),
        FOREIGN KEY(session_id,source_response_id) REFERENCES session_responses(session_id,id),
        CHECK((closed_position IS NULL)=(closed_index IS NULL)), CHECK(closed_position IS NULL OR closed_position>=introduced_position),
        CHECK(status!='revoked' OR closed_position IS NOT NULL)
      );
      CREATE TABLE session_tasks (
        id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, started_by_call_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, kind TEXT NOT NULL, name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','idle','ended')), outcome TEXT, reason TEXT,
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,id), FOREIGN KEY(session_id,started_by_call_id) REFERENCES session_calls(session_id,id) ON DELETE CASCADE,
        UNIQUE(session_id,started_by_call_id), CHECK((closed_position IS NULL)=(closed_index IS NULL)),
        CHECK(closed_position IS NULL OR closed_position>=introduced_position), CHECK(status!='ended' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE TABLE session_child_sessions (
        id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, turn_id TEXT NOT NULL,
        owner_type TEXT NOT NULL CHECK(owner_type IN ('call','task')), owner_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        name TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(session_id,id), UNIQUE(session_id,owner_type,owner_id)
      );
      CREATE TABLE session_child_deliveries (
        session_id TEXT NOT NULL, child_session_id TEXT NOT NULL, child_delivery_id TEXT NOT NULL, call_id TEXT NOT NULL,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        created_at TEXT NOT NULL, PRIMARY KEY(session_id,child_session_id,child_delivery_id),
        FOREIGN KEY(session_id,child_session_id) REFERENCES session_child_sessions(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,call_id) REFERENCES session_calls(session_id,id)
      );
      CREATE TABLE session_context_changes (
        id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, turn_id TEXT,
        introduced_position INTEGER NOT NULL CHECK(introduced_position>=0), introduced_index INTEGER NOT NULL CHECK(introduced_index>=0),
        closed_position INTEGER, closed_index INTEGER, kind TEXT NOT NULL,
        cause_json TEXT CHECK(cause_json IS NULL OR json_valid(cause_json)), trigger_json TEXT CHECK(trigger_json IS NULL OR json_valid(trigger_json)),
        status TEXT NOT NULL CHECK(status IN ('running','settled')), outcome TEXT, selects_turn_id TEXT,
        selects_none INTEGER NOT NULL CHECK(selects_none IN (0,1)), error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
        started_at TEXT NOT NULL, ended_at TEXT, PRIMARY KEY(session_id,id),
        FOREIGN KEY(session_id,turn_id) REFERENCES session_turns(session_id,id), FOREIGN KEY(session_id,selects_turn_id) REFERENCES session_turns(session_id,id),
        CHECK(NOT(selects_none=1 AND selects_turn_id IS NOT NULL)), CHECK((closed_position IS NULL)=(closed_index IS NULL)),
        CHECK(closed_position IS NULL OR closed_position>=introduced_position), CHECK(status!='settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
      );
      CREATE TABLE session_turn_attempts (
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>=0), operation TEXT NOT NULL,
        owner_token TEXT NOT NULL, history_revision INTEGER NOT NULL CHECK(history_revision>=0),
        settings_revision INTEGER NOT NULL CHECK(settings_revision>0), next_settings_revision INTEGER NOT NULL CHECK(next_settings_revision>0),
        workspace_generation TEXT NOT NULL, recovery_snapshot_json TEXT CHECK(recovery_snapshot_json IS NULL OR json_valid(recovery_snapshot_json)),
        status TEXT NOT NULL CHECK(status IN ('preparing','running','waiting','cancelling','completed','failed','cancelled','interrupted')),
        error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), started_at TEXT NOT NULL, ended_at TEXT,
        PRIMARY KEY(session_id,turn_id,attempt_epoch), FOREIGN KEY(session_id,turn_id) REFERENCES session_turns(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,settings_revision) REFERENCES session_settings(session_id,revision) DEFERRABLE INITIALLY DEFERRED,
        FOREIGN KEY(session_id,next_settings_revision) REFERENCES session_settings(session_id,revision) DEFERRABLE INITIALLY DEFERRED, UNIQUE(session_id,owner_token)
      );
      CREATE TABLE session_turn_recovery_boundaries (
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>=0),
        boundary_ordinal INTEGER NOT NULL CHECK(boundary_ordinal>=-1), model_run_id TEXT, commit_position INTEGER NOT NULL CHECK(commit_position>=0),
        settings_revision INTEGER NOT NULL CHECK(settings_revision>0), history_revision INTEGER NOT NULL CHECK(history_revision>=0),
        history_digest TEXT NOT NULL, instruction_digest TEXT NOT NULL, tool_catalog_digest TEXT NOT NULL, workspace_digest TEXT NOT NULL,
        compactor_version TEXT NOT NULL, remote_binding_json TEXT CHECK(remote_binding_json IS NULL OR json_valid(remote_binding_json)),
        snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), created_at TEXT NOT NULL,
        PRIMARY KEY(session_id,turn_id,attempt_epoch,boundary_ordinal),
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
        PRIMARY KEY(session_id,revision), FOREIGN KEY(session_id,context_change_id) REFERENCES session_context_changes(session_id,id) ON DELETE CASCADE,
        FOREIGN KEY(session_id,covered_turn_id) REFERENCES session_turns(session_id,id)
      );
      CREATE TABLE session_turn_plugin_snapshots (
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>=0),
        catalog_revision TEXT NOT NULL CHECK(length(catalog_revision)>0), snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), created_at TEXT NOT NULL,
        PRIMARY KEY(session_id,turn_id,attempt_epoch),
        FOREIGN KEY(session_id,turn_id,attempt_epoch) REFERENCES session_turn_attempts(session_id,turn_id,attempt_epoch) ON DELETE CASCADE
      );
      CREATE INDEX session_commits_by_id ON session_commits(session_id,commit_id);
      CREATE INDEX session_deliveries_by_turn ON session_deliveries(session_id,turn_id,introduced_position,introduced_index);
      CREATE INDEX session_calls_by_turn ON session_calls(session_id,turn_id,introduced_position,introduced_index);
      CREATE INDEX session_interactions_by_turn ON session_interactions(session_id,turn_id,status);
      PRAGMA application_id=${APPLICATION_ID};
      PRAGMA user_version=${SCHEMA_VERSION};
      COMMIT;`);
  }

  createSession(input: CreateRuntimeSessionInput): void {
    const at = input.createdAt ?? new Date().toISOString();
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
      // A fresh physical row identity distinguishes a recreated Session even
      // when an importer supplies the same product id and creation timestamp.
      this.db
        .prepare(`INSERT INTO sessions
          (rowid,id,status,next_commit_position,current_settings_revision,selected_turn_id,session_json,created_at,updated_at,ended_at)
          VALUES(random(),?,'new',0,1,NULL,?,?,?,NULL)`)
        .run(input.sessionId, JSON.stringify(emptySessionView().session), at, at);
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
        // Approval grants are the one Session-owned projection without a direct
        // sessions FK. Both of their parent FKs intentionally retain grants when
        // an individual response or interaction is removed, so delete them at the
        // Session-tree boundary before the remaining projections cascade.
        this.db
          .prepare("DELETE FROM session_approval_grants WHERE session_id IN (SELECT value FROM json_each(?))")
          .run(members);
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
  ): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT current_settings_revision FROM sessions WHERE id=?").get(sessionId);
      if (!current) throw new Error(`Runtime Session ${sessionId} does not exist`);
      if (Number(current.current_settings_revision) !== expectedRevision)
        throw new Error(`Runtime settings revision conflict: expected ${expectedRevision}`);
      const revision = expectedRevision + 1;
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
      return revision;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async load(sessionId: string): Promise<RuntimeSessionProjection<SessionView>> {
    return this.loadProjection(sessionId);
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
        WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch LIMIT 1`)
      .get(sessionId, turnId);
    return row
      ? normalizePersistedTurnPluginSnapshot(JSON.parse(String(row.snapshot_json)) as PersistedTurnPluginSnapshot)
      : null;
  }

  saveTurnPluginSnapshot(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly attemptEpoch: number;
    readonly catalogRevision: string;
    readonly snapshot: ResolvedTurnPluginSnapshot;
  }): void {
    const persisted = toPersistedTurnPluginSnapshot(input.snapshot);
    const value = JSON.stringify(persisted);
    const existing = this.db
      .prepare(`SELECT catalog_revision,snapshot_json FROM session_turn_plugin_snapshots
        WHERE session_id=? AND turn_id=? AND attempt_epoch=?`)
      .get(input.sessionId, input.turnId, input.attemptEpoch);
    if (existing) {
      if (String(existing.catalog_revision) !== input.catalogRevision || String(existing.snapshot_json) !== value) {
        throw new Error("local Turn plugin snapshot is immutable");
      }
      return;
    }
    this.db
      .prepare(`INSERT INTO session_turn_plugin_snapshots
        (session_id,turn_id,attempt_epoch,catalog_revision,snapshot_json,created_at) VALUES(?,?,?,?,?,?)`)
      .run(input.sessionId, input.turnId, input.attemptEpoch, input.catalogRevision, value, new Date().toISOString());
  }

  async appendWithContextCheckpoint(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    input: RuntimeContextCheckpointRecord,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.appendTransaction(sessionId, expectedPosition, commit, { type: "checkpoint", input });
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

  /** Host-only physical settlement after SessionCommands has committed the
   * logical Turn outcome. This does not append semantic facts. */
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
          AND status IN ('preparing','running','waiting','cancelling')`)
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
      if (
        !owner ||
        Number(owner.attempt_epoch) !== input.attemptEpoch ||
        !["preparing", "running"].includes(String(owner.status))
      ) {
        throw new Error("Runtime recovery boundary lost physical Turn ownership");
      }
      const session = this.db.prepare("SELECT next_commit_position FROM sessions WHERE id=?").get(input.sessionId);
      const commitPosition = Number(session?.next_commit_position ?? 0) - 1;
      if (commitPosition < 0) throw new Error("Runtime recovery boundary requires a committed Session state");
      const value = {
        ...input,
        commitPosition,
      };
      this.db
        .prepare(`INSERT INTO session_turn_recovery_boundaries(
          session_id,turn_id,attempt_epoch,boundary_ordinal,model_run_id,commit_position,settings_revision,
          history_revision,history_digest,instruction_digest,tool_catalog_digest,workspace_digest,
          compactor_version,remote_binding_json,snapshot_json,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          input.sessionId,
          input.turnId,
          input.attemptEpoch,
          input.stepIndex,
          input.modelRunId,
          commitPosition,
          value.settingsRevision,
          input.historyRevision,
          input.sourceHistoryDigest,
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
        WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch DESC,boundary_ordinal DESC LIMIT 1`)
      .get(sessionId, turnId);
    return row ? this.recoveryBoundary(row) : null;
  }

  private recoveryBoundary(row: Record<string, unknown>): LocalTurnRecoveryBoundary {
    return {
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      attemptEpoch: Number(row.attempt_epoch),
      stepIndex: Number(row.boundary_ordinal),
      settingsRevision: Number(row.settings_revision),
      modelRunId: row.model_run_id == null ? null : String(row.model_run_id),
      historyRevision: Number(row.history_revision),
      sourceHistoryRevision: Number(row.history_revision),
      sourceHistoryDigest: String(row.history_digest),
      instructionDigest: String(row.instruction_digest),
      toolCatalogDigest: String(row.tool_catalog_digest),
      workspaceDigest: String(row.workspace_digest),
      compactorVersion: String(row.compactor_version),
      remoteBinding: row.remote_binding_json == null ? null : (JSON.parse(String(row.remote_binding_json)) as string),
      snapshot: JSON.parse(String(row.snapshot_json)) as PersistedTurnRecoverySnapshot,
    };
  }

  /** Fence the crashed Desktop writer and install one replacement physical
   * owner. Logical recovery still re-enters SessionProgram. */
  claimRecoveryAttempt(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly settingsRevision: number;
    readonly workspaceGeneration: string;
    readonly startedAt: string;
  }): RecoveryClaim<number, { readonly boundary: LocalTurnRecoveryBoundary }> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(`SELECT attempt_epoch AS epoch,status,error_json,settings_revision,recovery_snapshot_json FROM session_turn_attempts
          WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch DESC LIMIT 1`)
        .get(input.sessionId, input.turnId);
      if (!row) throw new Error("Turn has no physical owner");
      const previous = Number(row.epoch);
      const boundaryRow = this.db
        .prepare(`SELECT * FROM session_turn_recovery_boundaries
          WHERE session_id=? AND turn_id=? AND attempt_epoch=?
          ORDER BY boundary_ordinal DESC LIMIT 1`)
        .get(input.sessionId, input.turnId, previous);
      const interruptionCount = this.db
        .prepare(`SELECT COUNT(*) AS value FROM session_turn_attempts
          WHERE session_id=? AND turn_id=? AND status='interrupted'`)
        .get(input.sessionId, input.turnId);
      const provisional =
        !boundaryRow && row.recovery_snapshot_json
          ? (() => {
              const projection = this.loadProjection(input.sessionId);
              return {
                sessionId: input.sessionId,
                turnId: input.turnId,
                attemptEpoch: previous,
                stepIndex: -1,
                settingsRevision: Number(row.settings_revision),
                modelRunId: null,
                historyRevision: projection.position,
                sourceHistoryRevision: projection.position,
                sourceHistoryDigest: sessionModelHistoryDigest(projection.view),
                instructionDigest: "",
                toolCatalogDigest: "",
                workspaceDigest: input.workspaceGeneration,
                compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
                remoteBinding: null,
                snapshot: JSON.parse(String(row.recovery_snapshot_json)) as PersistedTurnRecoverySnapshot,
                provisional: true as const,
              };
            })()
          : null;
      const classification = SessionRecovery.classify({
        status: String(row.status),
        interruptedAttempts: Number(interruptionCount?.value ?? 0),
        previousError: row.error_json ? JSON.parse(String(row.error_json)) : null,
        boundary: boundaryRow ? this.recoveryBoundary(boundaryRow) : provisional,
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
      const boundary = classification.boundary;
      this.db
        .prepare(`UPDATE session_turn_attempts SET status='interrupted',ended_at=?,
          error_json=? WHERE session_id=? AND turn_id=? AND attempt_epoch=?
          AND status IN ('preparing','running','waiting','cancelling')`)
        .run(
          input.startedAt,
          JSON.stringify({ code: "ATTEMPT_INTERRUPTED", message: "Desktop process restarted" }),
          input.sessionId,
          input.turnId,
          previous,
        );
      const attemptEpoch = previous + 1;
      this.db
        .prepare(`INSERT INTO session_turn_attempts
          (session_id,turn_id,attempt_epoch,operation,owner_token,history_revision,
           settings_revision,next_settings_revision,workspace_generation,recovery_snapshot_json,status,error_json,started_at,ended_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,? ,NULL,?,NULL)`)
        .run(
          input.sessionId,
          input.turnId,
          attemptEpoch,
          "recovery",
          randomUUID(),
          boundary.historyRevision,
          boundary.settingsRevision,
          input.settingsRevision,
          input.workspaceGeneration,
          JSON.stringify(boundary.snapshot),
          "running",
          input.startedAt,
        );
      if (boundaryRow)
        this.db
          .prepare(`INSERT INTO session_turn_recovery_boundaries(
          session_id,turn_id,attempt_epoch,boundary_ordinal,model_run_id,commit_position,settings_revision,
          history_revision,history_digest,instruction_digest,tool_catalog_digest,workspace_digest,
          compactor_version,remote_binding_json,snapshot_json,created_at
        ) SELECT session_id,turn_id,?,-1,model_run_id,commit_position,settings_revision,
          history_revision,history_digest,instruction_digest,tool_catalog_digest,workspace_digest,
          compactor_version,remote_binding_json,snapshot_json,?
          FROM session_turn_recovery_boundaries
          WHERE session_id=? AND turn_id=? AND attempt_epoch=? AND boundary_ordinal=?`)
          .run(attemptEpoch, input.startedAt, input.sessionId, input.turnId, previous, boundary.stepIndex);
      this.db.exec("COMMIT");
      return { state: "claimed", token: attemptEpoch, boundary: { ...boundary, attemptEpoch, stepIndex: -1 } };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async appendTransaction(
    sessionId: string,
    expectedPosition: number,
    submitted: RuntimeSessionCommit,
    turnAttempt?:
      | { readonly type: "start"; readonly attempt: RuntimeTurnAttemptRecord }
      | { readonly type: "settle"; readonly settlement: RuntimeTurnAttemptSettlement }
      | { readonly type: "write"; readonly ownership: RuntimeTurnAttemptOwnership }
      | { readonly type: "interrupted"; readonly ownership: RuntimeTurnAttemptOwnership }
      | {
          readonly type: "checkpoint";
          readonly input: RuntimeContextCheckpointRecord;
        },
  ): Promise<AppendCommitResult<SessionView>> {
    const commit = prepareJournalCommit(submitted);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const duplicate = this.db
        .prepare("SELECT digest FROM session_commits WHERE session_id=? AND commit_id=?")
        .get(sessionId, commit.commitId);
      if (duplicate?.digest === commit.digest) {
        const projection = this.loadProjection(sessionId);
        this.db.exec("COMMIT");
        return { type: "already-committed", projection };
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
        if (
          !owner ||
          Number(owner.attempt_epoch) !== turnAttempt.ownership.attemptEpoch ||
          !["preparing", "running"].includes(String(owner.status))
        ) {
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
      const { view, tables } = projectSessionCommit(sessionId, previous, commit.line);
      this.db
        .prepare(
          `INSERT INTO session_commits(session_id,position,commit_id,digest,line_json,committed_at) VALUES(?,?,?,?,?,?)`,
        )
        .run(sessionId, position, commit.commitId, commit.digest, JSON.stringify(commit.line), commit.line.at);
      this.writeProjection(sessionId, tables, commit.line.at);
      if (turnAttempt?.type === "start") {
        const attempt = turnAttempt.attempt;
        if (attempt.operation === "interaction-response") {
          throw new Error("Desktop Interaction responses require a live or recovered physical owner");
        }
        this.db
          .prepare(`INSERT INTO session_turn_attempts
            (session_id,turn_id,attempt_epoch,operation,owner_token,history_revision,
             settings_revision,next_settings_revision,workspace_generation,recovery_snapshot_json,status,error_json,started_at,ended_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?,NULL)`)
          .run(
            sessionId,
            attempt.turnId,
            attempt.attemptEpoch,
            attempt.operation,
            attempt.ownerToken,
            attempt.historyRevision,
            attempt.settingsRevision,
            attempt.nextSettingsRevision,
            attempt.workspaceGeneration,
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
              AND status IN ('preparing','running','waiting','cancelling')
              AND attempt_epoch = (SELECT MAX(attempt_epoch) FROM session_turn_attempts WHERE session_id=? AND turn_id=?)`)
          .run(
            settlement.status,
            settlement.error === undefined ? null : JSON.stringify(settlement.error),
            settlement.endedAt,
            sessionId,
            settlement.turnId,
            settlement.attemptEpoch,
            sessionId,
            settlement.turnId,
          );
        if (updated.changes !== 1)
          throw new RuntimeTurnAttemptOwnershipConflictError(sessionId, settlement, "active-write");
      } else if (turnAttempt?.type === "checkpoint") {
        const { binding, changeId, checkpoint, coveredTurnId } = turnAttempt.input;
        const owner = this.db
          .prepare(`SELECT attempt_epoch,status FROM session_turn_attempts
            WHERE session_id=? AND turn_id=? ORDER BY attempt_epoch DESC LIMIT 1`)
          .get(sessionId, turnAttempt.input.turnId);
        if (
          !owner ||
          Number(owner.attempt_epoch) !== turnAttempt.input.turnAttemptEpoch ||
          !["preparing", "running"].includes(String(owner.status))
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
      this.db.exec("COMMIT");
      const projection = context.publish(incarnation, view);
      this.committed.dispatchEvent(new Event(sessionId));
      return {
        type: "committed",
        projection,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  settings(id: string, revision?: number): RuntimeSessionSettings & { revision: number } {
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

  nextAttemptEpoch(id: string, turnId: string): number {
    const row = this.db
      .prepare("SELECT max(attempt_epoch) AS epoch FROM session_turn_attempts WHERE session_id=? AND turn_id=?")
      .get(id, turnId);
    return row?.epoch == null ? 0 : Number(row.epoch) + 1;
  }

  loadProjection(sessionId: string, beforePosition?: number): RuntimeSessionProjection<SessionView> {
    const context = SessionProjectionContext.open(this, sessionId);
    const read = () => {
      const session = this.db
        .prepare("SELECT next_commit_position, CAST(rowid AS TEXT) AS incarnation FROM sessions WHERE id=?")
        .get(sessionId);
      if (!session) throw new Error(`Runtime Session ${sessionId} does not exist`);
      const incarnation = String(session.incarnation);
      const view = this.readView(context, incarnation, Number(session.next_commit_position), beforePosition);
      return context.publish(incarnation, view);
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
