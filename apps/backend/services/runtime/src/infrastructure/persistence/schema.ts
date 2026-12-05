import type { PersistedTurnPluginSnapshot, PersistedTurnRecoverySnapshot } from "@repo/agent-runtime";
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

export interface PersistedWorkspaceFinalizationSummary {
  manifestSha256: string;
  files: number;
  bytes: number;
  created: number;
  updated: number;
  deleted: number;
}

/** SessionView projection metadata. The commit stream is the only authority. */
export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    status: text("status").notNull().default("new"),
    nextCommitPosition: bigint("next_commit_position", { mode: "number" }).notNull().default(0),
    currentSettingsRevision: bigint("current_settings_revision", { mode: "bigint" }).notNull().default(1n),
    selectedTurnId: text("selected_turn_id"),
    sessionJson: jsonb("session_json").$type<unknown>().notNull(),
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

export const sessionDeliveries = pgTable(
  "session_deliveries",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    principalJson: jsonb("principal_json").$type<unknown>(),
    requestDigest: text("request_digest"),
    sourceJson: jsonb("source_json").$type<unknown>(),
    status: text("status").notNull(),
    turnId: text("turn_id"),
    consumedPosition: bigint("consumed_position", { mode: "number" }),
    consumedIndex: bigint("consumed_index", { mode: "number" }),
    partsJson: jsonb("parts_json").$type<unknown>(),
    historyJson: jsonb("history_json").$type<unknown>(),
    outcome: text("outcome"),
    reason: text("reason"),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.consumedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_deliveries_status_check", sql`${t.status} IN ('admitted', 'consumed', 'settled')`),
    check("session_deliveries_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_deliveries_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_deliveries_consumed_index_check", sql`${t.consumedIndex} IS NULL OR ${t.consumedIndex} >= 0`),
    check("session_deliveries_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check(
      "session_deliveries_consumed_coordinate_check",
      sql`(${t.consumedPosition} IS NULL) = (${t.consumedIndex} IS NULL)`,
    ),
    check(
      "session_deliveries_closed_coordinate_check",
      sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`,
    ),
    check(
      "session_deliveries_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('handled', 'awaiting-input', 'applied', 'ignored', 'refused', 'failed')`,
    ),
    check(
      "session_deliveries_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_deliveries_consumed_positions_check",
      sql`${t.consumedPosition} IS NULL OR (${t.consumedPosition}, ${t.consumedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_deliveries_lifecycle_check",
      sql`${t.status} <> 'settled' OR (${t.closedPosition} IS NOT NULL AND ${t.outcome} IS NOT NULL)`,
    ),
  ],
);

export const sessionContextChanges = pgTable(
  "session_context_changes",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    turnId: text("turn_id"),
    causeJson: jsonb("cause_json").$type<unknown>(),
    triggerJson: jsonb("trigger_json").$type<unknown>(),
    status: text("status").notNull(),
    outcome: text("outcome"),
    selectsTurnId: text("selects_turn_id"),
    selectsNone: boolean("selects_none").notNull().default(false),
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
    uniqueIndex("ux_session_context_changes_one_active")
      .on(t.sessionId)
      .where(sql`${t.status} = 'running'`),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({ columns: [t.sessionId, t.selectsTurnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_context_changes_status_check", sql`${t.status} IN ('running', 'settled')`),
    check("session_context_changes_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_context_changes_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_context_changes_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check(
      "session_context_changes_closed_coordinate_check",
      sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`,
    ),
    check(
      "session_context_changes_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('completed', 'failed', 'cancelled', 'interrupted')`,
    ),
    check("session_context_changes_selection_check", sql`NOT (${t.selectsNone} AND ${t.selectsTurnId} IS NOT NULL)`),
    check(
      "session_context_changes_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_context_changes_lifecycle_check",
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

export const sessionContentParts = pgTable(
  "session_content_parts",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    modelRunId: text("model_run_id"),
    turnId: text("turn_id"),
    ordinal: bigint("ordinal", { mode: "number" }),
    kind: text("kind").notNull(),
    phase: text("phase").notNull(),
    valueJson: jsonb("value_json").$type<unknown>(),
    valueRefJson: jsonb("value_ref_json").$type<unknown>(),
    providerOptionsJson: jsonb("provider_options_json").$type<unknown>(),
    interrupted: boolean("interrupted").notNull().default(false),
    mediaType: text("media_type"),
    fallbackText: text("fallback_text"),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    foreignKey({
      columns: [t.sessionId, t.modelRunId],
      foreignColumns: [sessionModelRuns.sessionId, sessionModelRuns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.turnId],
      foreignColumns: [sessionTurns.sessionId, sessionTurns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_content_parts_owner_check", sql`num_nonnulls(${t.modelRunId}, ${t.turnId}) = 1`),
    uniqueIndex("ux_session_content_parts_model_ordinal").on(t.sessionId, t.modelRunId, t.ordinal),
    check("session_content_parts_ordinal_owner_check", sql`(${t.modelRunId} IS NULL) = (${t.ordinal} IS NULL)`),
    check("session_content_parts_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_content_parts_introduced_index_check", sql`${t.introducedIndex} >= 0`),
  ],
);

export const sessionCalls = pgTable(
  "session_calls",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    ownerType: text("owner_type").notNull(),
    ownerId: text("owner_id").notNull(),
    capabilityJson: jsonb("capability_json").$type<unknown>().notNull(),
    inputJson: jsonb("input_json").$type<unknown>(),
    inputRefJson: jsonb("input_ref_json").$type<unknown>(),
    inputSchemaJson: jsonb("input_schema_json").$type<unknown>(),
    inputDigest: text("input_digest").notNull(),
    catalogRevision: text("catalog_revision").notNull(),
    executionOwner: text("execution_owner").notNull(),
    providerOptionsJson: jsonb("provider_options_json").$type<unknown>(),
    ordinal: bigint("ordinal", { mode: "number" }).notNull(),
    inputErrorJson: jsonb("input_error_json").$type<unknown>(),
    status: text("status").notNull(),
    clearedByJson: jsonb("cleared_by_json").$type<unknown>(),
    taskId: text("task_id"),
    outcome: text("outcome"),
    terminalAttemptId: text("terminal_attempt_id"),
    errorJson: jsonb("error_json").$type<unknown>(),
    reason: text("reason"),
    causeJson: jsonb("cause_json").$type<unknown>(),
    label: text("label"),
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
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    uniqueIndex("ux_session_calls_owner_ordinal").on(t.sessionId, t.ownerType, t.ownerId, t.ordinal),
    check("session_calls_owner_check", sql`${t.ownerType} IN ('model_run', 'call', 'turn')`),
    check("session_calls_status_check", sql`${t.status} IN ('requested', 'running', 'settled')`),
    check("session_calls_execution_owner_check", sql`${t.executionOwner} IN ('runtime', 'client', 'provider')`),
    check("session_calls_ordinal_check", sql`${t.ordinal} >= 0`),
    check("session_calls_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_calls_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_calls_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check("session_calls_closed_coordinate_check", sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`),
    check(
      "session_calls_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_calls_lifecycle_check",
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
    foreignKey({
      columns: [t.sessionId, t.startedByCallId],
      foreignColumns: [sessionCalls.sessionId, sessionCalls.id],
    }).onDelete("cascade"),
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

export const sessionInteractions = pgTable(
  "session_interactions",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    subjectRevision: bigint("subject_revision", { mode: "number" }).notNull(),
    requestJson: jsonb("request_json").$type<unknown>().notNull(),
    approvalBindingJson: jsonb("approval_binding_json").$type<unknown>(),
    approvalPlanJson: jsonb("approval_plan_json").$type<unknown>(),
    permissionBindingJson: jsonb("permission_binding_json").$type<unknown>(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true, precision: 6 }),
    originJson: jsonb("origin_json").$type<unknown>(),
    audienceJson: jsonb("audience_json").$type<unknown>(),
    status: text("status").notNull(),
    outcome: text("outcome"),
    reason: text("reason"),
    causeJson: jsonb("cause_json").$type<unknown>(),
    responseJson: jsonb("response_json").$type<unknown>(),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    uniqueIndex("ux_session_interactions_one_open_subject")
      .on(t.sessionId, t.subjectType, t.subjectId)
      .where(sql`${t.status} = 'open'`),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_interactions_subject_check", sql`${t.subjectType} IN ('call', 'turn', 'task', 'response')`),
    check("session_interactions_subject_revision_check", sql`${t.subjectRevision} >= 0`),
    check("session_interactions_status_check", sql`${t.status} IN ('open', 'settled')`),
    check("session_interactions_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_interactions_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_interactions_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check(
      "session_interactions_closed_coordinate_check",
      sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`,
    ),
    check(
      "session_interactions_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_interactions_lifecycle_check",
      sql`${t.status} <> 'settled' OR (${t.closedPosition} IS NOT NULL AND ${t.outcome} IS NOT NULL)`,
    ),
  ],
);

export const sessionResponses = pgTable(
  "session_responses",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    interactionId: text("interaction_id").notNull(),
    deliveryId: text("delivery_id").notNull(),
    subjectRevision: bigint("subject_revision", { mode: "number" }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    valueDigest: text("value_digest").notNull(),
    valueJson: jsonb("value_json").$type<unknown>(),
    reviewDecisionJson: jsonb("review_decision_json").$type<unknown>(),
    status: text("status").notNull(),
    outcome: text("outcome"),
    reason: text("reason"),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    uniqueIndex("ux_session_responses_idempotency").on(t.sessionId, t.interactionId, t.idempotencyKey),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({
      columns: [t.sessionId, t.interactionId],
      foreignColumns: [sessionInteractions.sessionId, sessionInteractions.id],
    }),
    foreignKey({
      columns: [t.sessionId, t.deliveryId],
      foreignColumns: [sessionDeliveries.sessionId, sessionDeliveries.id],
    }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_responses_status_check", sql`${t.status} IN ('submitted', 'admitted', 'settled')`),
    check("session_responses_subject_revision_check", sql`${t.subjectRevision} >= 0`),
    check("session_responses_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_responses_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_responses_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check("session_responses_closed_coordinate_check", sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`),
    check(
      "session_responses_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_responses_lifecycle_check",
      sql`${t.status} <> 'settled' OR (${t.closedPosition} IS NOT NULL AND ${t.outcome} IS NOT NULL)`,
    ),
  ],
);

export const sessionExecutionAttempts = pgTable(
  "session_execution_attempts",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    callId: text("call_id").notNull(),
    ordinal: bigint("ordinal", { mode: "number" }).notNull(),
    turnAttemptEpoch: bigint("turn_attempt_epoch", { mode: "bigint" }).notNull(),
    actionDigest: text("action_digest").notNull(),
    authorityDigest: text("authority_digest").notNull(),
    policyRevision: text("policy_revision").notNull(),
    clearanceInteractionId: text("clearance_interaction_id"),
    sandboxProfile: text("sandbox_profile").notNull(),
    workspaceGeneration: text("workspace_generation").notNull(),
    planJson: jsonb("plan_json").$type<unknown>().notNull(),
    hostCapabilityDigest: text("host_capability_digest").notNull(),
    status: text("status").notNull(),
    outcome: text("outcome"),
    outputJson: jsonb("output_json").$type<unknown>(),
    outputRefJson: jsonb("output_ref_json").$type<unknown>(),
    errorJson: jsonb("error_json").$type<unknown>(),
    violationJson: jsonb("violation_json").$type<unknown>(),
    requiredAuthorityDigest: text("required_authority_digest"),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    uniqueIndex("ux_session_execution_attempts_ordinal").on(t.sessionId, t.callId, t.ordinal),
    uniqueIndex("ux_session_execution_attempts_one_active")
      .on(t.sessionId, t.callId)
      .where(sql`${t.status} IN ('prepared', 'running')`),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({ columns: [t.sessionId, t.callId], foreignColumns: [sessionCalls.sessionId, sessionCalls.id] }),
    foreignKey({
      columns: [t.sessionId, t.clearanceInteractionId],
      foreignColumns: [sessionInteractions.sessionId, sessionInteractions.id],
    }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_execution_attempts_status_check", sql`${t.status} IN ('prepared', 'running', 'settled')`),
    check("session_execution_attempts_ordinal_check", sql`${t.ordinal} > 0`),
    check("session_execution_attempts_turn_attempt_epoch_check", sql`${t.turnAttemptEpoch} >= 0`),
    check("session_execution_attempts_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_execution_attempts_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_execution_attempts_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check(
      "session_execution_attempts_closed_coordinate_check",
      sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`,
    ),
    check(
      "session_execution_attempts_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_execution_attempts_lifecycle_check",
      sql`${t.status} <> 'settled' OR (${t.closedPosition} IS NOT NULL AND ${t.outcome} IS NOT NULL)`,
    ),
  ],
);

export const sessionCallResults = pgTable(
  "session_call_results",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    terminalAttemptId: text("terminal_attempt_id"),
    outcome: text("outcome").notNull(),
    outputJson: jsonb("output_json").$type<unknown>(),
    outputRefJson: jsonb("output_ref_json").$type<unknown>(),
    modelOutputJson: jsonb("model_output_json").$type<unknown>(),
    modelOutputRefJson: jsonb("model_output_ref_json").$type<unknown>(),
    providerOptionsJson: jsonb("provider_options_json").$type<unknown>(),
    errorJson: jsonb("error_json").$type<unknown>(),
    settledPosition: bigint("settled_position", { mode: "number" }).notNull(),
    settledIndex: bigint("settled_index", { mode: "number" }).notNull(),
    settledAt: timestamp("settled_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.callId] }),
    foreignKey({ columns: [t.sessionId, t.callId], foreignColumns: [sessionCalls.sessionId, sessionCalls.id] }),
    foreignKey({
      columns: [t.sessionId, t.terminalAttemptId],
      foreignColumns: [sessionExecutionAttempts.sessionId, sessionExecutionAttempts.id],
    }),
    foreignKey({
      columns: [t.sessionId, t.settledPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check(
      "session_call_results_outcome_check",
      sql`${t.outcome} IN ('completed', 'failed', 'rejected', 'interrupted', 'abandoned')`,
    ),
    check("session_call_results_position_check", sql`${t.settledPosition} >= 0 AND ${t.settledIndex} >= 0`),
  ],
);

export const sessionPermissionGrants = pgTable(
  "session_permission_grants",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    sourceCallId: text("source_call_id").notNull(),
    scope: text("scope").notNull(),
    authorityJson: jsonb("authority_json").$type<unknown>().notNull(),
    authorityDigest: text("authority_digest").notNull(),
    policyRevision: text("policy_revision").notNull(),
    status: text("status").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true, precision: 6 }),
    reason: text("reason"),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    uniqueIndex("ux_session_permission_grants_source").on(t.sessionId, t.sourceCallId),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({
      columns: [t.sessionId, t.sourceCallId],
      foreignColumns: [sessionCalls.sessionId, sessionCalls.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_permission_grants_scope_check", sql`${t.scope} IN ('turn', 'session')`),
    check("session_permission_grants_status_check", sql`${t.status} IN ('active', 'revoked')`),
    check("session_permission_grants_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_permission_grants_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_permission_grants_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check(
      "session_permission_grants_closed_coordinate_check",
      sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`,
    ),
    check(
      "session_permission_grants_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_permission_grants_lifecycle_check",
      sql`${t.status} <> 'revoked' OR ${t.closedPosition} IS NOT NULL`,
    ),
  ],
);

export const sessionApprovalGrants = pgTable(
  "session_approval_grants",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    sourceInteractionId: text("source_interaction_id").notNull(),
    sourceResponseId: text("source_response_id").notNull(),
    cacheKeyJson: jsonb("cache_key_json").$type<unknown>().notNull(),
    cacheKeyDigest: text("cache_key_digest").notNull(),
    policyRevision: text("policy_revision").notNull(),
    status: text("status").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true, precision: 6 }),
    reason: text("reason"),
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
      columns: [t.sessionId, t.sourceInteractionId],
      foreignColumns: [sessionInteractions.sessionId, sessionInteractions.id],
    }),
    foreignKey({
      columns: [t.sessionId, t.sourceResponseId],
      foreignColumns: [sessionResponses.sessionId, sessionResponses.id],
    }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_approval_grants_status_check", sql`${t.status} IN ('active', 'revoked')`),
    check("session_approval_grants_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_approval_grants_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check(
      "session_approval_grants_closed_coordinate_check",
      sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`,
    ),
    check(
      "session_approval_grants_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check("session_approval_grants_lifecycle_check", sql`${t.status} <> 'revoked' OR ${t.closedPosition} IS NOT NULL`),
  ],
);

export const sessionEffects = pgTable(
  "session_effects",
  {
    id: text("id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    callId: text("call_id").notNull(),
    executionAttemptId: text("execution_attempt_id").notNull(),
    operationId: text("operation_id").notNull(),
    effectClass: text("effect_class").notNull(),
    inputDigest: text("input_digest").notNull(),
    status: text("status").notNull(),
    hostExecutionId: text("host_execution_id"),
    hostIncarnation: text("host_incarnation"),
    hostCapabilityDigest: text("host_capability_digest"),
    dispatchedPosition: bigint("dispatched_position", { mode: "number" }),
    dispatchedIndex: bigint("dispatched_index", { mode: "number" }),
    dispatchedAt: timestamp("dispatched_at", { mode: "date", withTimezone: true, precision: 6 }),
    outcome: text("outcome"),
    resultJson: jsonb("result_json").$type<unknown>(),
    errorJson: jsonb("error_json").$type<unknown>(),
    externalRef: text("external_ref"),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    closedPosition: bigint("closed_position", { mode: "number" }),
    closedIndex: bigint("closed_index", { mode: "number" }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    uniqueIndex("ux_session_effects_operation").on(t.sessionId, t.operationId),
    foreignKey({ columns: [t.sessionId, t.turnId], foreignColumns: [sessionTurns.sessionId, sessionTurns.id] }),
    foreignKey({ columns: [t.sessionId, t.callId], foreignColumns: [sessionCalls.sessionId, sessionCalls.id] }),
    foreignKey({
      columns: [t.sessionId, t.executionAttemptId],
      foreignColumns: [sessionExecutionAttempts.sessionId, sessionExecutionAttempts.id],
    }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.dispatchedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    foreignKey({
      columns: [t.sessionId, t.closedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_effects_class_check", sql`${t.effectClass} IN ('read', 'write', 'destructive', 'unknown')`),
    check("session_effects_status_check", sql`${t.status} IN ('claimed', 'dispatched', 'settled')`),
    check(
      "session_effects_dispatched_coordinate_check",
      sql`(${t.dispatchedPosition} IS NULL) = (${t.dispatchedIndex} IS NULL)`,
    ),
    check(
      "session_effects_dispatched_evidence_check",
      sql`((${t.status} = 'claimed' OR (${t.status} = 'settled' AND ${t.outcome} <> 'completed')) AND ${t.hostExecutionId} IS NULL AND ${t.hostIncarnation} IS NULL AND ${t.hostCapabilityDigest} IS NULL AND ${t.dispatchedPosition} IS NULL AND ${t.dispatchedAt} IS NULL) OR (${t.status} <> 'claimed' AND ${t.hostExecutionId} IS NOT NULL AND ${t.hostIncarnation} IS NOT NULL AND ${t.hostCapabilityDigest} IS NOT NULL AND ${t.dispatchedPosition} IS NOT NULL AND ${t.dispatchedAt} IS NOT NULL)`,
    ),
    check("session_effects_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_effects_introduced_index_check", sql`${t.introducedIndex} >= 0`),
    check("session_effects_closed_index_check", sql`${t.closedIndex} IS NULL OR ${t.closedIndex} >= 0`),
    check("session_effects_closed_coordinate_check", sql`(${t.closedPosition} IS NULL) = (${t.closedIndex} IS NULL)`),
    check(
      "session_effects_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('completed', 'failed', 'unknown')`,
    ),
    check(
      "session_effects_positions_check",
      sql`${t.closedPosition} IS NULL OR (${t.closedPosition}, ${t.closedIndex}) >= (${t.introducedPosition}, ${t.introducedIndex})`,
    ),
    check(
      "session_effects_lifecycle_check",
      sql`${t.status} <> 'settled' OR (${t.closedPosition} IS NOT NULL AND ${t.outcome} IS NOT NULL)`,
    ),
  ],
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

export const sessionChildDeliveries = pgTable(
  "session_child_deliveries",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    childSessionId: text("child_session_id").notNull(),
    childDeliveryId: text("child_delivery_id").notNull(),
    callId: text("call_id").notNull(),
    introducedPosition: bigint("introduced_position", { mode: "number" }).notNull(),
    introducedIndex: bigint("introduced_index", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.childSessionId, t.childDeliveryId] }),
    foreignKey({
      columns: [t.sessionId, t.childSessionId],
      foreignColumns: [sessionChildSessions.sessionId, sessionChildSessions.id],
    }),
    foreignKey({ columns: [t.sessionId, t.callId], foreignColumns: [sessionCalls.sessionId, sessionCalls.id] }),
    foreignKey({
      columns: [t.sessionId, t.introducedPosition],
      foreignColumns: [sessionCommits.sessionId, sessionCommits.position],
    }),
    check("session_child_deliveries_introduced_position_check", sql`${t.introducedPosition} >= 0`),
    check("session_child_deliveries_introduced_index_check", sql`${t.introducedIndex} >= 0`),
  ],
);

/** One physical invocation of a logical Turn. Retries, recovery and client continuations get a new epoch. */
export const sessionTurnAttempts = pgTable(
  "session_turn_attempts",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    operation: text("operation").notNull(),
    ownerToken: text("owner_token").notNull(),
    historyRevision: bigint("history_revision", { mode: "bigint" }).notNull(),
    settingsRevision: bigint("settings_revision", { mode: "bigint" }).notNull(),
    nextSettingsRevision: bigint("next_settings_revision", { mode: "bigint" }).notNull(),
    workspaceGeneration: text("workspace_generation").notNull(),
    recoverySnapshotJson: jsonb("recovery_snapshot_json").$type<PersistedTurnRecoverySnapshot>(),
    status: text("status").notNull(),
    errorJson: jsonb("error_json").$type<unknown>(),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true, precision: 6 }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId, t.attemptEpoch] }),
    uniqueIndex("ux_session_turn_attempts_owner_token").on(t.sessionId, t.ownerToken),
    foreignKey({
      columns: [t.sessionId, t.turnId],
      foreignColumns: [sessionTurns.sessionId, sessionTurns.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.settingsRevision],
      foreignColumns: [sessionSettings.sessionId, sessionSettings.revision],
    }),
    foreignKey({
      columns: [t.sessionId, t.nextSettingsRevision],
      foreignColumns: [sessionSettings.sessionId, sessionSettings.revision],
    }),
    index("ix_session_turn_attempts_turn_started").on(t.turnId, t.startedAt),
    check("session_turn_attempts_attempt_epoch_check", sql`${t.attemptEpoch} >= 0`),
    check("session_turn_attempts_history_revision_check", sql`${t.historyRevision} >= 0`),
    check("session_turn_attempts_settings_revision_check", sql`${t.settingsRevision} > 0`),
    check("session_turn_attempts_next_settings_revision_check", sql`${t.nextSettingsRevision} > 0`),
    check(
      "session_turn_attempts_status_check",
      sql`${t.status} IN ('preparing', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled', 'interrupted')`,
    ),
  ],
);

/** Immutable, non-secret plugin resolution. The earliest row freezes the logical Turn;
 * later physical attempts may only renew credentials against that projection. */
export const sessionTurnPluginSnapshots = pgTable(
  "session_turn_plugin_snapshots",
  {
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    catalogRevision: text("catalog_revision").notNull(),
    snapshot: jsonb("snapshot_json").$type<PersistedTurnPluginSnapshot>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId, t.attemptEpoch] }),
    foreignKey({
      columns: [t.sessionId, t.turnId, t.attemptEpoch],
      foreignColumns: [sessionTurnAttempts.sessionId, sessionTurnAttempts.turnId, sessionTurnAttempts.attemptEpoch],
    }).onDelete("cascade"),
    check("session_turn_plugin_snapshots_attempt_epoch_check", sql`${t.attemptEpoch} >= 0`),
    check("session_turn_plugin_snapshots_catalog_revision_check", sql`length(btrim(${t.catalogRevision})) > 0`),
  ],
);

/** Frozen, non-secret reconstruction facts. boundaryOrdinal -1 is the attempt-entry
 * boundary. Later rows mark ModelRun entry or physical suspension (no modelRunId). */
export const sessionTurnRecoveryBoundaries = pgTable(
  "session_turn_recovery_boundaries",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    attemptEpoch: bigint("attempt_epoch", { mode: "bigint" }).notNull(),
    boundaryOrdinal: bigint("boundary_ordinal", { mode: "number" }).notNull(),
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
    primaryKey({ columns: [t.sessionId, t.turnId, t.attemptEpoch, t.boundaryOrdinal] }),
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
    check("session_turn_recovery_boundaries_boundary_ordinal_check", sql`${t.boundaryOrdinal} >= -1`),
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
    primaryKey({ columns: [t.sessionId, t.revision] }),
    foreignKey({
      columns: [t.sessionId, t.contextChangeId],
      foreignColumns: [sessionContextChanges.sessionId, sessionContextChanges.id],
    }).onDelete("cascade"),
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
    inputBoundaryClosed: boolean("input_boundary_closed").notNull().default(false),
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
    finalizationSummary: jsonb("finalization_summary").$type<PersistedWorkspaceFinalizationSummary | null>(),
    finalizedAt: timestamp("finalized_at", { mode: "date", withTimezone: true, precision: 6 }),
    releasedAt: timestamp("released_at", { mode: "date", withTimezone: true, precision: 6 }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true, precision: 6 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.turnId, t.attemptEpoch] }),
    index("ix_session_turn_sandbox_executions_releasing").on(t.state, t.updatedAt),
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
