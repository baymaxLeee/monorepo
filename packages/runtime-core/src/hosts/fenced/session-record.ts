import { ensureExecutionCapacity } from "../../agent/capacity.js";
import { nextTurnDelivery } from "../../execution/session/next-input.js";
import { assertSessionLine } from "../../harness/session-machine/lines.js";
import { canonicalDigest, freezeJson } from "../../protocol/canonical.js";
import { emptySessionView } from "../../protocol/session-projection/fold.js";
import type { SessionView } from "../../protocol/session-projection/index.js";
import { isAgentMailboxMessage, isProgramCall, subjectTurn } from "../../protocol/session-projection/selectors.js";
import { type RuntimeSessionCommit, RuntimeTurnAttemptOwnershipConflictError } from "./storage.js";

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
  session_turns: ["session_id", "id"],
  session_model_runs: ["session_id", "id"],
  session_tasks: ["session_id", "id"],
  session_child_sessions: ["session_id", "id"],
  session_turn_attempts: ["session_id", "turn_id", "attempt_epoch"],
  session_turn_recovery_boundaries: ["session_id", "turn_id"],
  session_context_checkpoints: ["session_id"],
  session_program_cursors: ["session_id", "call_id"],
  session_turn_plugin_snapshots: ["session_id", "turn_id"],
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

/** Fold exactly the JSON that either SQL adapter can recover after a restart.
 * Take ownership before asynchronous admission or validation of the transaction. */
export function prepareJournalCommit(submitted: RuntimeSessionCommit): RuntimeSessionCommit {
  const line = JSON.parse(JSON.stringify(submitted.line)) as RuntimeSessionCommit["line"];
  if (line.facts.length === 0) throw new Error("Runtime Session commits must contain at least one fact");
  if (canonicalDigest(line) !== submitted.digest) throw new Error("Runtime Session commit digest is invalid");
  const programCursor = submitted.programCursor;
  const first = line.facts.find((f) => f.type === "call.requested" && f.data.program?.cursorDigest);
  if (programCursor || first) {
    if (
      !programCursor ||
      first?.type !== "call.requested" ||
      !("callId" in first.data.owner) ||
      first.data.owner.callId !== programCursor.callId ||
      first.data.program?.cursorDigest !== canonicalDigest(programCursor)
    )
      throw new Error("Program checkpoint does not match its child batch");
  }
  return { commitId: submitted.commitId, digest: submitted.digest, line, ...(programCursor && { programCursor }) };
}

// Stop can change the latest attempt without advancing the journal. Both
// stores check the locked attempt before appending an external input.
function admissionOwner(sessionId: string, turnId: string, liveEpoch?: number) {
  return {
    turnId,
    assertCurrent(owner: { attemptEpoch: number; status: string; live: boolean } | undefined) {
      if (!owner) throw new Error(`Active Turn ${turnId} has no execution attempt`);
      // Only network approval is bound to a particular live execution.
      if (liveEpoch === undefined) {
        if (owner.status === "running" || owner.status === "waiting") return;
      } else if (owner.status === "running" && owner.live && owner.attemptEpoch === liveEpoch) return;
      throw new RuntimeTurnAttemptOwnershipConflictError(
        sessionId,
        { turnId, attemptEpoch: liveEpoch ?? owner.attemptEpoch },
        "active-write",
      );
    },
  };
}

/**
 * Project the shared semantic Session view into host-neutral persistence rows.
 * Journal, immutable settings, and recovery-control rows have separate owners,
 * so their contract tables are present with no fabricated records.
 */
export function projectSessionCommit(
  sessionId: string,
  previous: SessionView,
  line: RuntimeSessionCommit["line"],
  checkpoint?: { turnId: string; changeId: string },
) {
  const changed = emptySessionView();
  const view = assertSessionLine(previous, line, changed);
  if (checkpoint) {
    const change = view.contextChanges[checkpoint.changeId];
    if (
      change?.closedAt !== previous.position ||
      change.turnId !== checkpoint.turnId ||
      change.kind !== "compaction" ||
      change.outcome !== "completed"
    )
      throw new Error("A checkpoint requires its own completed compaction in this commit");
  }
  const selectedTurnId = view.selection === null ? null : (view.selection?.turnId ?? view.session.latestTurnId ?? null);
  const tables: Record<RuntimeSessionPersistenceTableName, RuntimePersistenceRecord[]> = {
    sessions: [
      {
        id: sessionId,
        status: view.session.status,
        next_commit_position: view.position,
        selected_turn_id: selectedTurnId,
        title: view.session.title?.text ?? null,
        has_queued_turn: nextTurnDelivery(view) !== undefined,
        ended_at: view.session.endedAt ?? null,
      },
    ],
    session_commits: [],
    session_settings: [],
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
    session_tasks: [],
    session_child_sessions: [],
    session_turn_attempts: [],
    session_turn_recovery_boundaries: [],
    session_context_checkpoints: [],
    session_program_cursors: [],
    session_turn_plugin_snapshots: [],
  };

  let additionalAgents = 0;
  for (const row of Object.values(changed.tasks)) {
    if (row.kind === "agent") {
      additionalAgents += Number(row.status === "running") - Number(previous.tasks[row.taskId]?.status === "running");
    }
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
  }

  const tablesChanged = (
    Object.keys(RUNTIME_SESSION_PERSISTENCE_PRIMARY_KEYS) as RuntimeSessionPersistenceTableName[]
  ).map((table) => ({
    table,
    primaryKey: RUNTIME_SESSION_PERSISTENCE_PRIMARY_KEYS[table],
    records: tables[table],
  }));
  const admitted = line.facts.find((fact) => fact.type === "response.admitted");
  const interaction = admitted && previous.interactions[view.responses[admitted.data.responseId].interactionId];
  const turnId = interaction && subjectTurn(previous, interaction);
  const target = interaction?.request.networkTarget;
  const attempt = target && previous.attempts[target.attemptId];
  if (admitted && (!turnId || (target && attempt?.status !== "running")))
    throw new Error("Interaction has no active subject");
  const source = line.facts.find((fact) => fact.type === "delivery.admitted")?.data.source;
  const inputTurnId =
    source && "turnInput" in source && !isAgentMailboxMessage(source) ? source.targetTurnId : undefined;
  const admissionTurnId = turnId ?? inputTurnId;
  return {
    view: freezeJson(view),
    tables: tablesChanged,
    closedPrograms: line.facts.flatMap(({ type, data }) =>
      type === "call.settled" && isProgramCall(view.calls[data.callId]) ? [data.callId] : [],
    ),
    // The host reads the committed tree under its writer lock before publishing this delta.
    agentAdmission:
      additionalAgents > 0 ? (running: number) => ensureExecutionCapacity(running, additionalAgents) : undefined,
    admissionOwner: admissionTurnId ? admissionOwner(sessionId, admissionTurnId, attempt?.turnAttemptEpoch) : undefined,
  };
}
