import { canonicalDigest } from "../protocol/canonical.js";
import { advanceSessionView } from "../protocol/session-projection/fold.js";
import type { CallRow, SessionView } from "../protocol/session-projection/index.js";
import { freezeProjection } from "../session/live-projection.js";
import type { RuntimeSessionCommit } from "./journal.js";

export type RuntimePersistenceValue =
  | null
  | boolean
  | number
  | string
  | readonly RuntimePersistenceValue[]
  | { readonly [key: string]: RuntimePersistenceValue };

export type RuntimePersistenceRecord = Readonly<Record<string, RuntimePersistenceValue>>;

/** Runtime persistence JSON columns share one explicit cross-host naming contract. */
export function isRuntimePersistenceJsonColumn(column: string): boolean {
  return column.endsWith("_json");
}

export const RUNTIME_SESSION_PERSISTENCE_PRIMARY_KEYS = {
  sessions: ["id"],
  session_commits: ["session_id", "position"],
  session_settings: ["session_id", "revision"],
  session_deliveries: ["session_id", "id"],
  session_turns: ["session_id", "id"],
  session_model_runs: ["session_id", "id"],
  session_content_parts: ["session_id", "id"],
  session_calls: ["session_id", "id"],
  session_call_results: ["session_id", "call_id"],
  session_execution_attempts: ["session_id", "id"],
  session_effects: ["session_id", "id"],
  session_interactions: ["session_id", "id"],
  session_responses: ["session_id", "id"],
  session_permission_grants: ["session_id", "id"],
  session_approval_grants: ["session_id", "id"],
  session_tasks: ["session_id", "id"],
  session_child_sessions: ["session_id", "id"],
  session_child_deliveries: ["session_id", "child_session_id", "child_delivery_id"],
  session_context_changes: ["session_id", "id"],
  session_turn_attempts: ["session_id", "turn_id", "attempt_epoch"],
  session_turn_recovery_boundaries: ["session_id", "turn_id", "attempt_epoch", "boundary_ordinal"],
  session_context_checkpoints: ["session_id", "revision"],
  session_turn_plugin_snapshots: ["session_id", "turn_id", "attempt_epoch"],
} as const;

export type RuntimeSessionPersistenceTableName = keyof typeof RUNTIME_SESSION_PERSISTENCE_PRIMARY_KEYS;

export interface RuntimeSessionPersistenceTableProjection {
  readonly table: RuntimeSessionPersistenceTableName;
  readonly primaryKey: readonly string[];
  readonly records: readonly RuntimePersistenceRecord[];
}

function value(input: unknown): RuntimePersistenceValue {
  return (input === undefined ? null : input) as RuntimePersistenceValue;
}

function owner(input: Record<string, string>): readonly [string, string] {
  if (typeof input.modelRunId === "string") return ["model_run", input.modelRunId];
  if (typeof input.callId === "string") return ["call", input.callId];
  if (typeof input.turnId === "string") return ["turn", input.turnId];
  if (typeof input.changeId === "string") return ["change", input.changeId];
  if (typeof input.taskId === "string") return ["task", input.taskId];
  if (typeof input.responseId === "string") return ["response", input.responseId];
  throw new Error("Runtime owner has no supported identity");
}

function turnForCall(view: SessionView, callId: string, seen = new Set<string>()): string {
  if (seen.has(callId)) throw new Error(`Runtime Call owner cycle at ${callId}`);
  seen.add(callId);
  const row = view.calls[callId];
  if (!row) throw new Error(`Runtime Call ${callId} is missing`);
  if ("turnId" in row.owner) return row.owner.turnId;
  if ("callId" in row.owner) return turnForCall(view, row.owner.callId, seen);
  const modelRun = view.modelRuns[row.owner.modelRunId];
  if (!modelRun) throw new Error(`Runtime ModelRun ${row.owner.modelRunId} is missing`);
  if ("turnId" in modelRun.owner) return modelRun.owner.turnId;
  const contextChange = view.contextChanges[modelRun.owner.changeId];
  if (contextChange?.turnId) return contextChange.turnId;
  throw new Error(`Runtime Call ${callId} has no owning Turn`);
}

function turnForInteraction(view: SessionView, interactionId: string, seen = new Set<string>()): string {
  if (seen.has(interactionId)) throw new Error(`Runtime Interaction owner cycle at ${interactionId}`);
  seen.add(interactionId);
  const row = view.interactions[interactionId];
  if (!row) throw new Error(`Runtime Interaction ${interactionId} is missing`);
  if ("turnId" in row.subject) return row.subject.turnId;
  if ("callId" in row.subject) return turnForCall(view, row.subject.callId);
  if ("taskId" in row.subject) {
    const task = view.tasks[row.subject.taskId];
    if (!task) throw new Error(`Runtime Task ${row.subject.taskId} is missing`);
    return turnForCall(view, task.startedBy.callId);
  }
  const response = view.responses[row.subject.responseId];
  if (!response) throw new Error(`Runtime Response ${row.subject.responseId} is missing`);
  return turnForInteraction(view, response.interactionId, seen);
}

function terminalCallResult(row: CallRow): RuntimePersistenceRecord | undefined {
  if (row.status !== "settled" || row.closedAt === undefined || row.closedIndex === undefined || !row.endedAt)
    return undefined;
  return {
    outcome: row.outcome!,
    output_json: value(row.output),
    output_ref_json: value(row.outputRef),
    model_output_json: value(row.modelOutput),
    model_output_ref_json: value(row.modelOutputRef),
    provider_options_json: value(row.resultProviderOptions),
    error_json: value(row.error),
    settled_position: row.closedAt,
    settled_index: row.closedIndex,
    settled_at: row.endedAt,
  };
}

/** Fold exactly the JSON that either SQL adapter can recover after a restart.
 * Take ownership before asynchronous admission or validation of the transaction. */
export function prepareJournalCommit(submitted: RuntimeSessionCommit): RuntimeSessionCommit {
  const line = JSON.parse(JSON.stringify(submitted.line)) as RuntimeSessionCommit["line"];
  if (line.facts.length === 0) throw new Error("Runtime Session commits must contain at least one fact");
  if (canonicalDigest(line) !== submitted.digest) throw new Error("Runtime Session commit digest is invalid");
  return { commitId: submitted.commitId, digest: submitted.digest, line };
}

/**
 * Project the shared semantic Session view into host-neutral persistence rows.
 * Journal, immutable settings, and recovery-control rows have separate owners,
 * so their contract tables are present with no fabricated records.
 */
export function projectSessionCommit(sessionId: string, previous: SessionView, line: RuntimeSessionCommit["line"]) {
  const { view, changed } = advanceSessionView(previous, line);
  const selectedTurnId = view.selection === null ? null : (view.selection?.turnId ?? view.session.latestTurnId ?? null);
  const tables: Record<RuntimeSessionPersistenceTableName, RuntimePersistenceRecord[]> = {
    sessions: [
      {
        id: sessionId,
        status: view.session.status,
        next_commit_position: view.position,
        selected_turn_id: selectedTurnId,
        session_json: value(view.session),
        ended_at: view.session.endedAt ?? null,
      },
    ],
    session_commits: [],
    session_settings: [],
    session_deliveries: Object.values(changed.deliveries).map((row) => ({
      id: row.deliveryId,
      session_id: sessionId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      consumed_position: row.consumedAt ?? null,
      consumed_index: row.consumedIndex ?? null,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      principal_json: value(row.principal),
      source_json: value(row.source),
      status: row.status,
      turn_id: row.turnId ?? null,
      parts_json: value(row.parts),
      history_json: value(row.history),
      outcome: row.outcome ?? null,
      reason: row.reason ?? null,
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    })),
    session_turns: Object.values(changed.turns).map((row) => ({
      id: row.turnId,
      session_id: sessionId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      cause_json: value(row.cause),
      follows_turn_id: row.follows,
      status: row.status,
      model_run_count: row.modelRunCount ?? 0,
      reply_json: value(row.reply),
      outcome: row.outcome ?? null,
      error_json: value(row.error),
      ended_by_json: value(row.endedBy),
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    })),
    session_model_runs: Object.values(changed.modelRuns).map((row) => {
      const [ownerType, ownerId] = owner(row.owner);
      return {
        id: row.modelRunId,
        session_id: sessionId,
        owner_type: ownerType === "change" ? "context_change" : ownerType,
        owner_id: ownerId,
        settings_revision: row.settingsRevision,
        continuation_json: value(row.continuation),
        introduced_position: row.introducedAt,
        introduced_index: row.introducedIndex,
        closed_position: row.closedAt ?? null,
        closed_index: row.closedIndex ?? null,
        status: row.status,
        ordinal: row.ordinal ?? null,
        model_id: row.modelId ?? null,
        provider_attempt: row.attempt ?? null,
        outcome: row.outcome ?? null,
        finish_reason: row.finishReason ?? null,
        generation_id: row.generationId ?? null,
        error_json: value(row.error),
        usage_json: value(row.usage),
        started_at: row.startedAt,
        ended_at: row.endedAt ?? null,
      };
    }),
    session_content_parts: Object.values(changed.contentParts).map((row) => ({
      id: row.partId,
      session_id: sessionId,
      model_run_id: row.modelRunId ?? null,
      turn_id: row.turnId ?? null,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      kind: row.kind,
      phase: row.phase,
      ordinal: row.ordinal ?? null,
      value_json: value(row.value),
      value_ref_json: value(row.valueRef),
      provider_options_json: value(row.providerOptions),
      interrupted: row.interrupted === true,
      media_type: row.mediaType ?? null,
      fallback_text: row.fallbackText ?? null,
      created_at: row.startedAt,
    })),
    session_calls: [],
    session_call_results: [],
    session_execution_attempts: [],
    session_effects: [],
    session_interactions: [],
    session_responses: [],
    session_permission_grants: [],
    session_approval_grants: [],
    session_tasks: [],
    session_child_sessions: [],
    session_child_deliveries: [],
    session_context_changes: [],
    session_turn_attempts: [],
    session_turn_recovery_boundaries: [],
    session_context_checkpoints: [],
    session_turn_plugin_snapshots: [],
  };

  for (const row of Object.values(changed.calls)) {
    const [ownerType, ownerId] = owner(row.owner);
    tables.session_calls.push({
      id: row.callId,
      session_id: sessionId,
      turn_id: turnForCall(view, row.callId),
      owner_type: ownerType,
      owner_id: ownerId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      ordinal: row.ordinal,
      capability_json: value(row.capability),
      input_json: value(row.input),
      input_ref_json: value(row.inputRef),
      input_schema_json: value(row.inputSchemaInput),
      input_digest: row.inputDigest,
      catalog_revision: row.catalogRevision,
      execution_owner: row.executionOwner,
      provider_options_json: value(row.providerOptions),
      input_error_json: value(row.inputError),
      status: row.status,
      cleared_by_json: value(row.clearedBy),
      task_id: row.taskId ?? null,
      outcome: row.outcome ?? null,
      terminal_attempt_id: row.terminalAttemptId ?? null,
      output_of_call_id: row.outputOf?.callId ?? null,
      error_json: value(row.error),
      reason: row.reason ?? null,
      cause_json: value(row.cause),
      label: row.label ?? null,
      usage_json: value(row.usage),
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    });
    const result = terminalCallResult(row);
    if (result !== undefined) {
      tables.session_call_results.push({
        session_id: sessionId,
        call_id: row.callId,
        terminal_attempt_id: row.terminalAttemptId ?? null,
        ...result,
      });
    }
  }

  for (const row of Object.values(changed.interactions)) {
    const [subjectType, subjectId] = owner(row.subject);
    tables.session_interactions.push({
      id: row.interactionId,
      session_id: sessionId,
      turn_id: turnForInteraction(view, row.interactionId),
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      subject_type: subjectType,
      subject_id: subjectId,
      subject_revision: row.subjectRevision,
      request_json: value(row.request),
      approval_binding_json: value(row.approvalBinding),
      approval_plan_json: value(row.approvalPlan),
      permission_binding_json: value(row.permissionBinding),
      expires_at: row.expiresAt ?? null,
      origin_json: value(row.origin),
      audience_json: value(row.audience),
      status: row.status,
      outcome: row.outcome ?? null,
      reason: row.reason ?? null,
      cause_json: value(row.cause),
      response_json: value(row.response),
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    });
  }

  for (const row of Object.values(changed.responses)) {
    tables.session_responses.push({
      id: row.responseId,
      session_id: sessionId,
      turn_id: turnForInteraction(view, row.interactionId),
      interaction_id: row.interactionId,
      delivery_id: row.deliveryId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      subject_revision: row.subjectRevision,
      idempotency_key: row.idempotencyKey,
      value_digest: row.valueDigest,
      value_json: value(row.value),
      review_decision_json: value(row.reviewDecision),
      status: row.status,
      outcome: row.outcome ?? null,
      reason: row.reason ?? null,
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    });
  }

  for (const row of Object.values(changed.permissionGrants)) {
    tables.session_permission_grants.push({
      id: row.grantId,
      session_id: sessionId,
      turn_id: turnForCall(view, row.sourceCallId),
      source_call_id: row.sourceCallId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      scope: row.scope,
      authority_json: value(row.authority),
      authority_digest: row.authorityDigest,
      policy_revision: row.policyRevision,
      status: row.status,
      expires_at: row.expiresAt ?? null,
      reason: row.reason ?? null,
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    });
  }

  for (const row of Object.values(changed.approvalGrants)) {
    tables.session_approval_grants.push({
      id: row.grantId,
      session_id: sessionId,
      source_interaction_id: row.sourceInteractionId,
      source_response_id: row.sourceResponseId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      cache_key_json: value(row.cacheKey),
      cache_key_digest: row.cacheKeyDigest,
      policy_revision: row.policyRevision,
      status: row.status,
      expires_at: row.expiresAt ?? null,
      reason: row.reason ?? null,
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    });
  }

  for (const row of Object.values(changed.tasks)) {
    tables.session_tasks.push({
      id: row.taskId,
      session_id: sessionId,
      turn_id: turnForCall(view, row.startedBy.callId),
      started_by_call_id: row.startedBy.callId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      kind: row.kind,
      name: row.name,
      status: row.status,
      outcome: row.outcome ?? null,
      reason: row.reason ?? null,
      error_json: value(row.error),
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    });
  }

  for (const row of Object.values(changed.childSessions)) {
    const [ownerType, ownerId] = owner(row.owner);
    const task = ownerType === "task" ? view.tasks[ownerId] : undefined;
    const turnId = ownerType === "call" ? turnForCall(view, ownerId) : turnForCall(view, task!.startedBy.callId);
    tables.session_child_sessions.push({
      id: row.sessionId,
      session_id: sessionId,
      turn_id: turnId,
      owner_type: ownerType,
      owner_id: ownerId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      name: row.name,
      created_at: row.startedAt,
    });
    const previousCount = previous.childSessions[row.sessionId]?.deliveries?.length ?? 0;
    for (const delivery of row.deliveries?.slice(previousCount) ?? []) {
      tables.session_child_deliveries.push({
        session_id: sessionId,
        child_session_id: row.sessionId,
        child_delivery_id: delivery.deliveryId,
        call_id: delivery.callId,
        introduced_position: delivery.introducedAt,
        introduced_index: delivery.introducedIndex,
        created_at: delivery.startedAt,
      });
    }
  }

  tables.session_execution_attempts.push(
    ...Object.values(changed.attempts).map((row) => ({
      id: row.attemptId,
      session_id: sessionId,
      turn_id: turnForCall(view, row.callId),
      call_id: row.callId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      ordinal: row.ordinal,
      turn_attempt_epoch: row.turnAttemptEpoch,
      action_digest: row.actionDigest,
      authority_digest: row.authorityDigest,
      policy_revision: row.policyRevision,
      clearance_interaction_id: row.clearanceInteractionId ?? null,
      sandbox_profile: row.sandboxProfile,
      workspace_generation: row.workspaceGeneration,
      plan_json: value(row.plan),
      host_capability_digest: row.plan.hostCapabilityDigest,
      status: row.status,
      outcome: row.outcome ?? null,
      output_json: value(row.output),
      output_ref_json: value(row.outputRef),
      error_json: value(row.error),
      violation_json: value(row.violation),
      required_authority_digest: row.requiredAuthorityDigest ?? null,
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    })),
  );

  tables.session_effects.push(
    ...Object.values(changed.effects).map((row) => ({
      id: row.effectId,
      session_id: sessionId,
      turn_id: turnForCall(view, row.callId),
      call_id: row.callId,
      execution_attempt_id: row.attemptId,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      operation_id: row.operationId,
      effect_class: row.effectClass,
      input_digest: row.inputDigest,
      status: row.status,
      host_execution_id: row.hostExecutionId ?? null,
      host_incarnation: row.hostIncarnation ?? null,
      host_capability_digest: row.hostCapabilityDigest ?? null,
      dispatched_position: row.dispatchedPosition ?? null,
      dispatched_index: row.dispatchedIndex ?? null,
      dispatched_at: row.dispatchedAt ?? null,
      outcome: row.outcome ?? null,
      external_ref: row.externalRef ?? null,
      result_json: value(row.result),
      error_json: value(row.error),
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    })),
  );

  tables.session_context_changes.push(
    ...Object.values(changed.contextChanges).map((row) => ({
      id: row.changeId,
      session_id: sessionId,
      turn_id: row.turnId ?? null,
      introduced_position: row.introducedAt,
      introduced_index: row.introducedIndex,
      closed_position: row.closedAt ?? null,
      closed_index: row.closedIndex ?? null,
      kind: row.kind,
      cause_json: value(row.cause),
      trigger_json: value(row.trigger),
      status: row.status,
      outcome: row.outcome ?? null,
      selects_turn_id: row.selects && "turnId" in row.selects ? row.selects.turnId : null,
      selects_none: row.selects === null,
      error_json: value(row.error),
      started_at: row.startedAt,
      ended_at: row.endedAt ?? null,
    })),
  );

  const tablesChanged = (
    Object.keys(RUNTIME_SESSION_PERSISTENCE_PRIMARY_KEYS) as RuntimeSessionPersistenceTableName[]
  ).map((table) => ({
    table,
    primaryKey: RUNTIME_SESSION_PERSISTENCE_PRIMARY_KEYS[table],
    records: tables[table],
  }));
  return { view: freezeProjection(view), tables: tablesChanged };
}
