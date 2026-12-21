import type { PersistedTurnPluginSnapshot } from "@repo/agent-plugins";
import type { PersistedTurnRecoverySnapshot } from "@repo/runtime-core";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

import type { SandboxScope } from "#runtime/transport";

import type { WorkspaceFinalizationSummary } from "../../application/agent/runs/sandbox-reconciliation.js";

/** SessionView projection metadata. The commit stream is the only authority. */
export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    status: text("status").notNull().default("new"),
    nextCommitPosition: bigint("next_commit_position", { mode: "number" }).notNull().default(0),
    currentSettingsRevision: bigint("current_settings_revision", { mode: "bigint" }).notNull().default(1n),
    selectedTurnId: text("selected_turn_id"),
    title: text("title"),
    hasQueuedTurn: boolean("has_queued_turn").notNull().default(false),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    index("ix_sessions_updated").on(t.updatedAt),
    check("sessions_next_commit_position_check", sql`${t.nextCommitPosition} >= 0`),
    check("sessions_current_settings_revision_check", sql`${t.currentSettingsRevision} > 0`),
    check("sessions_status_check", sql`${t.status} IN ('new', 'open', 'ended')`),
  ],
);

/** Append-only, position-addressed Session commit stream. */
export const sessionCommits = pgTable(
  "session_commits",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    position: bigint("position", { mode: "number" }).notNull(),
    commitId: text("commit_id").notNull(),
    digest: text("digest").notNull(),
    lineJson: jsonb("line_json").$type<unknown>().notNull(),
    committedAt: timestamp("committed_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.position] }),
    uniqueIndex("ux_session_commits_commit_id").on(t.sessionId, t.commitId),
    check("session_commits_position_check", sql`${t.position} >= 0`),
    check("session_commits_digest_check", sql`length(btrim(${t.digest})) > 0`),
  ],
);

/** Immutable settings revisions captured by every model run. */
export const sessionSettings = pgTable(
  "session_settings",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    providerId: text("provider_id").notNull(),
    model: text("model").notNull(),
    reasoningEffort: text("reasoning_effort"),
    authorizationMode: text("authorization_mode").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.revision] }),
    index("ix_session_settings_latest").on(t.sessionId, t.revision),
    check("session_settings_revision_check", sql`${t.revision} > 0`),
    check("session_settings_provider_id_check", sql`length(btrim(${t.providerId})) > 0`),
    check("session_settings_model_check", sql`length(btrim(${t.model})) > 0`),
    check(
      "session_settings_authorization_mode_check",
      sql`${t.authorizationMode} IN ('ask-for-approval', 'risk-based-approval', 'full-access')`,
    ),
  ],
);

export const sessionTurns = pgTable(
  "session_turns",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    causeJson: jsonb("cause_json").$type<unknown>().notNull(),
    followsTurnId: text("follows_turn_id"),
    status: text("status").notNull(),
    modelRunCount: bigint("model_run_count", { mode: "number" }).notNull().default(0),
    replyJson: jsonb("reply_json").$type<string[]>(),
    outcome: text("outcome"),
    errorJson: jsonb("error_json").$type<unknown>(),
    endedByJson: jsonb("ended_by_json").$type<unknown>(),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    uniqueIndex("ux_session_turns_one_active")
      .on(t.sessionId)
      .where(sql`${t.status} = 'running'`),
    foreignKey({ columns: [t.sessionId, t.followsTurnId], foreignColumns: [t.sessionId, t.id] }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_turns_status_check", sql`${t.status} IN ('running', 'settled')`),
    check("session_turns_model_run_count_check", sql`${t.modelRunCount} >= 0`),
    check("session_turns_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_turns_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_turns_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check("session_turns_closed_coordinate_check", sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`),
    check(
      "session_turns_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('completed', 'failed', 'cancelled')`,
    ),
    check(
      "session_turns_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_turns_lifecycle_check",
      sql`${t.status} <> 'settled' OR (${t.closedPosition} IS NOT NULL AND ${t.outcome} IS NOT NULL)`,
    ),
  ],
);

export const sessionModelRuns = pgTable(
  "session_model_runs",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    ownerType: text("owner_type").notNull(),
    ownerId: text("owner_id").notNull(),
    continuationJson: jsonb("continuation_json").$type<{ reason: "length"; ordinal: number }>(),
    settingsRevision: bigint("settings_revision", { mode: "bigint" }).notNull(),
    status: text("status").notNull(),
    ordinal: bigint("ordinal", { mode: "number" }),
    modelId: text("model_id"),
    providerAttempt: bigint("provider_attempt", { mode: "number" }),
    outcome: text("outcome"),
    finishReason: text("finish_reason"),
    generationId: text("generation_id"),
    errorJson: jsonb("error_json").$type<unknown>(),
    usageJson: jsonb("usage_json").$type<unknown>(),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    foreignKey({
      columns: [t.sessionId, t.settingsRevision],
      foreignColumns: [sessionSettings.sessionId, sessionSettings.revision],
    }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    uniqueIndex("ux_session_model_runs_owner_ordinal").on(t.sessionId, t.ownerType, t.ownerId, t.ordinal),
    check("session_model_runs_owner_check", sql`${t.ownerType} IN ('turn', 'context_change')`),
    check("session_model_runs_status_check", sql`${t.status} IN ('requested', 'running', 'settled')`),
    check("session_model_runs_settings_revision_check", sql`${t.settingsRevision} > 0`),
    check("session_model_runs_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_model_runs_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_model_runs_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check("session_model_runs_ordinal_check", sql`${t.ordinal} IS NULL OR ${t.ordinal} >= 0`),
    check("session_model_runs_provider_attempt_check", sql`${t.providerAttempt} IS NULL OR ${t.providerAttempt} >= 0`),
    check(
      "session_model_runs_closed_coordinate_check",
      sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`,
    ),
    check(
      "session_model_runs_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('completed', 'failed', 'interrupted', 'abandoned')`,
    ),
    check(
      "session_model_runs_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_model_runs_lifecycle_check",
      sql`${t.status} <> 'settled' OR (${t.closedPosition} IS NOT NULL AND ${t.outcome} IS NOT NULL)`,
    ),
  ],
);

export const sessionTasks = pgTable(
  "session_tasks",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    startedByCallId: text("started_by_call_id").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull(),
    outcome: text("outcome"),
    reason: text("reason"),
    errorJson: jsonb("error_json").$type<unknown>(),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    uniqueIndex("ux_session_tasks_started_by_call").on(t.sessionId, t.startedByCallId),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({ columns: [t.sessionId], foreignColumns: [sessions.id] }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_tasks_status_check", sql`${t.status} IN ('running', 'idle', 'ended')`),
    check("session_tasks_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_tasks_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_tasks_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check("session_tasks_closed_coordinate_check", sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`),
    check(
      "session_tasks_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('completed', 'failed', 'cancelled')`,
    ),
    check(
      "session_tasks_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_tasks_lifecycle_check",
      sql`${t.status} <> 'ended' OR (${t.closedPosition} IS NOT NULL AND ${t.outcome} IS NOT NULL)`,
    ),
  ],
);

export const sessionProgramCursors = pgTable(
  "session_program_cursors",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    stateJson: jsonb("state_json").$type<unknown>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.callId] })],
);

export const sessionHostOperations = pgTable(
  "session_host_operations",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    operationId: text("operation_id").notNull(),
    inputDigest: text("input_digest").notNull(),
    hostExecutionId: text("host_execution_id").notNull(),
    hostIncarnation: text("host_incarnation").notNull(),
    hostCapabilityDigest: text("host_capability_digest").notNull(),
    state: text("state").notNull(),
    outputJson: jsonb("output_json").$type<unknown>(),
    modelOutputJson: jsonb("model_output_json").$type<unknown>(),
    errorJson: jsonb("error_json").$type<unknown>(),
    dispatchedAt: timestamp("dispatched_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.operationId] }),
    check("session_host_operations_state_check", sql`${t.state} IN ('running', 'completed', 'failed', 'cancelled')`),
    check("session_host_operations_terminal_check", sql`${t.state} = 'running' OR ${t.endedAt} IS NOT NULL`),
  ],
);

export const sessionChildSessions = pgTable(
  "session_child_sessions",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    ownerType: text("owner_type").notNull(),
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    uniqueIndex("ux_session_child_sessions_owner").on(t.sessionId, t.ownerType, t.ownerId),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_child_sessions_owner_check", sql`${t.ownerType} IN ('call', 'task')`),
    check("session_child_sessions_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_child_sessions_introduced_index_check", sql`${t.introducedIndex} >= 0`),
  ],
);

/** One physical invocation of a logical Turn. Recovery gets a new epoch. */
export const sessionTurnAttempts = pgTable(
  "session_turn_attempts",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    operation: text("operation").notNull(),
    historyRevision: bigint("history_revision", { mode: "bigint" }).notNull(),
    settingsRevision: bigint("settings_revision", { mode: "bigint" }).notNull(),
    recoverySnapshotJson: jsonb("recovery_snapshot_json").$type<PersistedTurnRecoverySnapshot>(),
    status: text("status").notNull(),
    errorJson: jsonb("error_json").$type<unknown>(),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId, t.attemptEpoch] }),
    foreignKey({
      columns: [t.sessionId, t.turnId],
      foreignColumns: [sessionTurns.sessionId, sessionTurns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.settingsRevision],
      foreignColumns: [sessionSettings.sessionId, sessionSettings.revision],
    }),
    index("ix_session_turn_attempts_turn_started").on(t.turnId, t.startedAt),
    check("session_turn_attempts_attempt_epoch_check", sql`${t.attemptEpoch} >= 0`),
    check("session_turn_attempts_history_revision_check", sql`${t.historyRevision} >= 0`),
    check("session_turn_attempts_settings_revision_check", sql`${t.settingsRevision} > 0`),
    check(
      "session_turn_attempts_status_check",
      sql`${t.status} IN ('running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled', 'interrupted')`,
    ),
  ],
);

/** An immutable, non-secret plugin projection per Turn. */
export const sessionTurnPluginSnapshots = pgTable(
  "session_turn_plugin_snapshots",
  {
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    snapshot: jsonb("snapshot_json").$type<PersistedTurnPluginSnapshot>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId] }),
    foreignKey({
      columns: [t.sessionId, t.turnId, t.attemptEpoch],
      foreignColumns: [sessionTurnAttempts.sessionId, sessionTurnAttempts.turnId, sessionTurnAttempts.attemptEpoch],
    }).onDelete("cascade"),
    check("session_turn_plugin_snapshots_attempt_epoch_check", sql`${t.attemptEpoch} >= 0`),
  ],
);

/** Last complete recovery point of a logical Turn with the epoch that produced it. */
export const sessionTurnRecoveryBoundaries = pgTable(
  "session_turn_recovery_boundaries",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    modelRunId: text("model_run_id"),
    commitPosition: bigint("commit_position", { mode: "number" }).notNull(),
    historyRevision: bigint("history_revision", { mode: "bigint" }).notNull(),
    settingsRevision: bigint("settings_revision", { mode: "bigint" }).notNull(),
    historyDigest: text("history_digest").notNull(),
    instructionDigest: text("instruction_digest").notNull(),
    toolCatalogDigest: text("tool_catalog_digest").notNull(),
    workspaceDigest: text("workspace_digest").notNull(),
    compactorVersion: text("compactor_version").notNull(),
    remoteBindingJson: jsonb("remote_binding_json").$type<unknown>(),
    snapshot: jsonb("snapshot_json").$type<PersistedTurnRecoverySnapshot>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId] }),
    foreignKey({
      columns: [t.sessionId, t.turnId, t.attemptEpoch],
      foreignColumns: [sessionTurnAttempts.sessionId, sessionTurnAttempts.turnId, sessionTurnAttempts.attemptEpoch],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.modelRunId],
      foreignColumns: [sessionModelRuns.sessionId, sessionModelRuns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.commitPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }).onDelete("cascade"),
    index("ix_session_turn_recovery_boundaries_session").on(t.sessionId, t.createdAt),
    check("session_turn_recovery_boundaries_attempt_epoch_check", sql`${t.attemptEpoch} >= 0`),
    check("session_turn_recovery_boundaries_commit_position_check", sql`${t.commitPosition} >= 0`),
    check("session_turn_recovery_boundaries_history_revision_check", sql`${t.historyRevision} >= 0`),
    check("session_turn_recovery_boundaries_settings_revision_check", sql`${t.settingsRevision} > 0`),
  ],
);

/** Revision-fenced rolling summary derived from Session facts. */
export const sessionContextCheckpoints = pgTable(
  "session_context_checkpoints",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    contextChangeId: text("context_change_id").notNull(),
    coveredTurnId: text("covered_turn_id"),
    sourceHistoryRevision: bigint("source_history_revision", { mode: "bigint" }).notNull(),
    sourceHistoryDigest: text("source_history_digest").notNull(),
    instructionDigest: text("instruction_digest").notNull(),
    toolCatalogDigest: text("tool_catalog_digest").notNull(),
    workspaceDigest: text("workspace_digest").notNull(),
    compactorVersion: text("compactor_version").notNull(),
    remoteBindingJson: jsonb("remote_binding_json").$type<unknown>(),
    stateJson: jsonb("state_json").$type<Record<string, unknown>>().notNull(),
    estimatedTokens: bigint("estimated_tokens", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId] }),
    foreignKey({ columns: [t.sessionId], foreignColumns: [sessions.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.sessionId, t.coveredTurnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    check("session_context_checkpoints_revision_check", sql`${t.revision} > 0`),
    check("session_context_checkpoints_history_revision_check", sql`${t.sourceHistoryRevision} >= 0`),
    check("session_context_checkpoints_estimated_tokens_check", sql`${t.estimatedTokens} >= 0`),
  ],
);

/** Active writer claim. The thread primary key is the database-enforced one-active-Turn gate. */
export const sessionTurnLeases = pgTable(
  "session_turn_leases",
  {
    sessionId: varchar("session_id", { length: 32 })
      .primaryKey()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: varchar("turn_id", { length: 128 }).notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    heartbeatAt: timestamp("heartbeat_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    uniqueIndex("ux_session_turn_leases_turn_id").on(t.sessionId, t.turnId),
    foreignKey({
      columns: [t.sessionId, t.turnId],
      foreignColumns: [sessionTurns.sessionId, sessionTurns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.turnId, t.attemptEpoch],
      foreignColumns: [sessionTurnAttempts.sessionId, sessionTurnAttempts.turnId, sessionTurnAttempts.attemptEpoch],
    }).onDelete("cascade"),
  ],
);

export const sessionTurnSandboxExecutions = pgTable(
  "session_turn_sandbox_executions",
  {
    turnId: varchar("turn_id", { length: 128 }).notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    workspaceGeneration: bigint("workspace_generation", { mode: "bigint" }).notNull(),
    sessionId: varchar("session_id", { length: 32 })
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    state: varchar("state", { length: 20 }).notNull(),
    environment: jsonb("environment").$type<NonNullable<SandboxScope["environment"]>>(),
    sandboxId: varchar("sandbox_id", { length: 128 }),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true, precision: 6 }),
    lastError: text("last_error"),
    terminalOutcome: varchar("terminal_outcome", { length: 32 }),
    finalizationSummary: jsonb("finalization_summary").$type<WorkspaceFinalizationSummary | null>(),
    finalizedAt: timestamp("finalized_at", { mode: "date", withTimezone: true, precision: 6 }),
    releasedAt: timestamp("released_at", { mode: "date", withTimezone: true, precision: 6 }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId, t.attemptEpoch] }),
    index("ix_session_turn_sandbox_executions_releasing").on(t.state, t.updatedAt),
    check(
      "turn_sandbox_executions_state_check",
      sql`${t.state} IN ('restoring','active','detaching','detached','finalizing','releasing','released')`,
    ),
    check(
      "turn_sandbox_executions_detach_check",
      sql`${t.state} NOT IN ('detaching','detached') OR (${t.environment} IS NULL AND ${t.sandboxId} IS NOT NULL)`,
    ),
    foreignKey({
      columns: [t.sessionId, t.turnId],
      foreignColumns: [sessionTurns.sessionId, sessionTurns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.turnId, t.attemptEpoch],
      foreignColumns: [sessionTurnAttempts.sessionId, sessionTurnAttempts.turnId, sessionTurnAttempts.attemptEpoch],
    }).onDelete("cascade"),
  ],
);

/** Immutable file mutations committed by one sandbox attempt. */
export const sessionWorkspaceEffects = pgTable(
  "session_workspace_effects",
  {
    id: varchar("id", { length: 64 }).notNull(),
    sessionId: varchar("session_id", { length: 32 }).notNull(),
    turnId: varchar("turn_id", { length: 128 }).notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    producer: varchar("producer", { length: 32 }).notNull(),
    callId: varchar("call_id", { length: 128 }),
    operation: varchar("operation", { length: 12 }).notNull(),
    fileId: varchar("file_id", { length: 32 }).notNull(),
    workspacePath: varchar("workspace_path", { length: 1024 }).notNull(),
    baseRevisionId: uuid("base_revision_id"),
    resultRevisionId: uuid("result_revision_id"),
    basePathGeneration: bigint("base_path_generation", { mode: "bigint" }),
    resultPathGeneration: bigint("result_path_generation", { mode: "bigint" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId, t.id] }),
    index("ix_session_workspace_effects_attempt").on(t.turnId, t.attemptEpoch, t.createdAt),
    index("ix_session_workspace_effects_file").on(t.sessionId, t.fileId, t.createdAt),
    foreignKey({
      columns: [t.sessionId, t.turnId],
      foreignColumns: [sessionTurns.sessionId, sessionTurns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.turnId, t.attemptEpoch],
      foreignColumns: [sessionTurnAttempts.sessionId, sessionTurnAttempts.turnId, sessionTurnAttempts.attemptEpoch],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.fileId],
      foreignColumns: [sessionFiles.sessionId, sessionFiles.id],
    }).onDelete("cascade"),
  ],
);

export const sessionSandboxWorkspaceCheckout = pgTable(
  "session_sandbox_workspace_checkout",
  {
    sessionId: varchar("session_id", { length: 32 }).notNull(),
    turnId: varchar("turn_id", { length: 128 }).notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    workspacePath: text("workspace_path").notNull(),
    fileId: varchar("file_id", { length: 32 }).notNull(),
    pathGeneration: bigint("path_generation", { mode: "number" }).notNull(),
    etag: text("etag").notNull(),
    sha256: text("sha256").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId, t.attemptEpoch, t.workspacePath] }),
    foreignKey({
      columns: [t.sessionId, t.turnId, t.attemptEpoch],
      foreignColumns: [
        sessionTurnSandboxExecutions.sessionId,
        sessionTurnSandboxExecutions.turnId,
        sessionTurnSandboxExecutions.attemptEpoch,
      ],
    }).onDelete("cascade"),
  ],
);

export const sessionFiles = pgTable(
  "session_files",
  {
    id: varchar("id", { length: 32 }).primaryKey(),
    sessionId: varchar("session_id", { length: 32 })
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    title: varchar("title", { length: 255 }).notNull(),
    filename: varchar("filename", { length: 255 }).notNull(),
    workspacePath: varchar("workspace_path", { length: 1024 }).notNull(),
    workspaceState: varchar("workspace_state", { length: 20 }).notNull().default("live"),
    pathGeneration: bigint("path_generation", { mode: "bigint" }).notNull().default(1n),
    mediaType: varchar("media_type", { length: 255 }).notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 255 }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    contentGeneration: bigint("content_generation", { mode: "bigint" }).notNull().default(1n),
    contentEtag: varchar("content_etag", { length: 32 }).notNull(),
    lastWriterType: varchar("last_writer_type", { length: 20 }).notNull(),
    lastWriterId: varchar("last_writer_id", { length: 128 }),
  },
  (t) => [
    index("ix_session_files_thread").on(t.sessionId, t.createdAt),
    index("ix_session_files_asset_revision").on(t.assetId, t.revisionId),
    uniqueIndex("ux_session_files_idempotency").on(t.sessionId, t.idempotencyKey),
    uniqueIndex("ux_session_files_live_workspace_path")
      .on(t.sessionId, t.workspacePath)
      .where(sql`${t.workspaceState} = 'live'`),
  ],
);

/** Immutable agent publication of an exact durable file revision. */
export const sessionArtifactOccurrences = pgTable(
  "session_artifact_occurrences",
  {
    id: varchar("id", { length: 32 }).primaryKey(),
    sessionId: varchar("session_id", { length: 32 }).notNull(),
    turnId: varchar("turn_id", { length: 128 }).notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    callId: varchar("call_id", { length: 128 }).notNull(),
    artifactIndex: integer("artifact_index").notNull(),
    fileId: varchar("file_id", { length: 32 }).notNull(),
    assetId: uuid("asset_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    workspacePath: varchar("workspace_path", { length: 1024 }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    uniqueIndex("ux_session_artifact_occurrences_publication").on(t.turnId, t.attemptEpoch, t.callId, t.artifactIndex),
    index("ix_session_artifact_occurrences_file_revision").on(t.sessionId, t.fileId, t.revisionId),
    index("ix_session_artifact_occurrences_attempt").on(t.turnId, t.attemptEpoch, t.artifactIndex),
    foreignKey({
      columns: [t.sessionId, t.turnId],
      foreignColumns: [sessionTurns.sessionId, sessionTurns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.turnId, t.attemptEpoch],
      foreignColumns: [sessionTurnAttempts.sessionId, sessionTurnAttempts.turnId, sessionTurnAttempts.attemptEpoch],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.fileId],
      foreignColumns: [sessionFiles.sessionId, sessionFiles.id],
    }).onDelete("cascade"),
  ],
);

export const sessionFileSaveOperations = pgTable(
  "session_file_save_operations",
  {
    sessionId: varchar("session_id", { length: 32 })
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    operationId: varchar("operation_id", { length: 80 }).notNull(),
    fileId: varchar("file_id", { length: 32 })
      .notNull()
      .references(() => sessionFiles.id, { onDelete: "cascade" }),
    expectedEtag: varchar("expected_etag", { length: 34 }).notNull(),
    contentSha256: varchar("content_sha256", { length: 64 }).notNull(),
    operationType: varchar("operation_type", { length: 20 }).notNull(),
    workspacePath: varchar("workspace_path", { length: 1024 }),
    expectedPathGeneration: bigint("expected_path_generation", { mode: "bigint" }),
    writerType: varchar("writer_type", { length: 20 }).notNull(),
    writerId: varchar("writer_id", { length: 128 }).notNull(),
    status: varchar("status", { length: 20 }).notNull(),
    leaseUntil: timestamp("lease_until", { mode: "date", withTimezone: true, precision: 6 }),
    resultJson: jsonb("result_json").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.operationId] }),
    index("ix_session_file_save_operations_file").on(t.fileId, t.createdAt),
    index("ix_session_file_save_operations_pending")
      .on(t.status, t.leaseUntil)
      .where(sql`${t.status} = 'pending'`),
  ],
);

export const assetClaimIntents = pgTable(
  "asset_claim_intents",
  {
    ownerType: varchar("owner_type", { length: 64 }).notNull(),
    ownerId: varchar("owner_id", { length: 128 }).notNull(),
    slot: varchar("slot", { length: 128 }).notNull(),
    assetId: uuid("asset_id").notNull(),
    revisionId: uuid("revision_id"),
    kind: varchar("kind", { length: 20 }).notNull(),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    desiredState: varchar("desired_state", { length: 20 }).notNull(),
    deliveredAt: timestamp("delivered_at", { mode: "date", withTimezone: true, precision: 6 }),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    leaseUntil: timestamp("lease_until", { mode: "date", withTimezone: true, precision: 6 }),
    stateVersion: bigint("state_version", { mode: "bigint" }).notNull().default(1n),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerType, t.ownerId, t.slot] }),
    index("ix_asset_claim_intents_due").on(t.deliveredAt, t.nextAttemptAt, t.leaseUntil),
  ],
);

export const sessionArtifactCleanupOutbox = pgTable(
  "session_artifact_cleanup_outbox",
  {
    sessionId: varchar("session_id", { length: 32 }).primaryKey(),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    claimedAt: timestamp("claimed_at", { mode: "date", withTimezone: true, precision: 6 }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [index("ix_session_artifact_cleanup_outbox_available").on(t.availableAt, t.createdAt)],
);
