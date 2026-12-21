import type { RuntimeContextCheckpointWrite } from "../../context/history.js";
import type { PersistedTurnRecoverySnapshot } from "../../execution/session/checkpoint.js";
import type { CommitLine, ErrorInfo, Fact, StoredLine } from "../../protocol/session-events/index.js";

/** LISTEN/EventTarget is a latency hint; a bounded rescan recovers its final lost wake without a later commit. */
export const RUNTIME_SESSION_COMMIT_RESCAN_MS = 15_000;

/** Replaceable, private recovery state. Only its digest enters the event stream. */
export interface ProgramCursor {
  readonly callId: string;
  readonly signingKey: string;
  readonly continuation: string;
}

export interface RuntimeSessionCommit {
  readonly programCursor?: ProgramCursor;
  /** Stable across retries of this logical write. */
  readonly commitId: string;
  /** Canonical digest of `line`. A stale writer recomputes on the latest position. Reusing an id with different content at the current position fails. */
  readonly digest: string;
  readonly line: CommitLine<Fact>;
}

/** An inbox delivery is committed with its sender's receipt. */
export interface RuntimeMailboxDelivery {
  readonly sessionId: string;
  readonly expectedPosition: number;
  readonly commit: RuntimeSessionCommit;
}

export type RuntimeCommitGuard =
  | { readonly type: "start"; readonly attempt: RuntimeTurnAttemptRecord }
  | { readonly type: "settle"; readonly settlement: RuntimeTurnAttemptSettlement }
  | {
      readonly type: "write";
      readonly ownership: RuntimeTurnAttemptOwnership;
      readonly delivery?: RuntimeMailboxDelivery;
    }
  | { readonly type: "interrupted"; readonly ownership: RuntimeTurnAttemptOwnership }
  | { readonly type: "checkpoint"; readonly checkpoint: RuntimeContextCheckpointRecord };

export interface RuntimeSessionProjection<TView = unknown> {
  readonly sessionId: string;
  readonly position: number;
  readonly view: TView;
}

/** Read atomically with the journal head. A historical prefix still reports
 * the current Session revision. Existing ModelRuns retain their own revision. */
export interface RuntimeSessionRead<TView = unknown> extends RuntimeSessionProjection<TView> {
  readonly currentSettingsRevision: number;
}

export interface RuntimeSessionSettings {
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort?: string | null;
  readonly authorizationMode: "ask-for-approval" | "risk-based-approval" | "full-access";
}

export interface CreateRuntimeSessionInput {
  readonly sessionId: string;
  readonly settings: RuntimeSessionSettings;
  readonly createdAt?: string;
}

export type RuntimeTurnAttemptOperation = "delivery" | "regenerate" | "recovery";

export type RuntimeTurnAttemptStatus =
  | "running"
  | "waiting"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface RuntimeTurnAttemptRecord {
  readonly turnId: string;
  readonly attemptEpoch: number;
  readonly operation: RuntimeTurnAttemptOperation;
  readonly historyRevision: number;
  readonly settingsRevision: number;
  readonly status: "running";
  readonly startedAt: string;
  readonly recoverySnapshot?: PersistedTurnRecoverySnapshot;
}

export interface RuntimeTurnAttemptSettlement {
  readonly turnId: string;
  readonly attemptEpoch: number;
  readonly status: Exclude<RuntimeTurnAttemptStatus, "running">;
  readonly error?: ErrorInfo;
  readonly endedAt: string;
}

export interface RuntimeTurnAttemptOwnership {
  readonly turnId: string;
  readonly attemptEpoch: number;
}

export interface RuntimeContextCheckpointBinding {
  readonly sourceHistoryRevision: number;
  readonly sourceHistoryDigest: string;
  readonly instructionDigest: string;
  readonly toolCatalogDigest: string;
  readonly workspaceDigest: string;
  readonly compactorVersion: string;
  readonly remoteBinding?: string | null;
}

export interface RuntimeContextCheckpointRecord {
  readonly changeId: string;
  readonly turnId: string;
  readonly coveredTurnId: string | null;
  readonly turnAttemptEpoch: number;
  readonly triggerInputTokens: number;
  readonly checkpoint: RuntimeContextCheckpointWrite;
  readonly binding: RuntimeContextCheckpointBinding;
}

export interface RuntimeHostOperationRecord {
  readonly operationId: string;
  readonly inputDigest: string;
  readonly hostExecutionId: string;
  readonly hostIncarnation: string;
  readonly hostCapabilityDigest: string;
  readonly state: "running" | "completed" | "failed" | "cancelled";
  readonly output?: unknown;
  readonly modelOutput?: unknown;
  readonly error?: ErrorInfo;
  readonly dispatchedAt: string;
  readonly endedAt?: string;
}

export interface RuntimeHostOperationAdmission {
  readonly admitted: boolean;
  readonly operation: RuntimeHostOperationRecord;
}

export type RuntimeHostOperationOwner = Pick<RuntimeHostOperationRecord, "hostExecutionId" | "hostIncarnation">;

export interface RuntimeHostOperationStore {
  dispatchHostOperation(
    sessionId: string,
    operation: RuntimeHostOperationRecord,
  ): Promise<RuntimeHostOperationAdmission>;
  settleHostOperation(
    sessionId: string,
    operationId: string,
    owner: RuntimeHostOperationOwner,
    settlement: Pick<RuntimeHostOperationRecord, "state" | "output" | "modelOutput" | "error" | "endedAt">,
  ): Promise<RuntimeHostOperationRecord>;
  loadHostOperation(sessionId: string, operationId: string): Promise<RuntimeHostOperationRecord | null>;
}

export interface AppendCommitResult<TView = unknown> {
  readonly type: "committed" | "already-committed";
  readonly projection: RuntimeSessionProjection<TView>;
}

/** Optimistic concurrency conflict at the Session commit boundary. Hosts must
 * surface this exact error so the shared writer can reload and recompute the
 * transition from the new authoritative projection. */
export class RuntimeSessionPositionConflictError extends Error {
  readonly name = "RuntimeSessionPositionConflictError";

  constructor(
    readonly sessionId: string,
    readonly expectedPosition: number,
    readonly currentPosition: number,
  ) {
    super(`Runtime Session ${sessionId} position conflict: expected ${expectedPosition}, current ${currentPosition}`);
  }
}

export class RuntimeTurnAttemptOwnershipConflictError extends Error {
  readonly name = "RuntimeTurnAttemptOwnershipConflictError";

  constructor(
    readonly sessionId: string,
    readonly ownership: RuntimeTurnAttemptOwnership,
    readonly operation: "active-write" | "interrupted-terminalization",
  ) {
    super(
      `Runtime ${operation} lost physical Turn ownership for ${sessionId}/${ownership.turnId}/${ownership.attemptEpoch}`,
    );
  }
}

/**
 * The only durable write port for the shared Runtime lifecycle. The adapter
 * must append the commit and update every relational projection in one local
 * database transaction guarded by expectedPosition.
 */
export interface RuntimeSessionJournal<TView = unknown> {
  load(sessionId: string, beforePosition?: number): Promise<RuntimeSessionRead<TView>>;
  append(sessionId: string, expectedPosition: number, commit: RuntimeSessionCommit): Promise<AppendCommitResult<TView>>;
  /** Tail durable lines starting at the next unread zero-based position. */
  subscribe?(sessionId: string, fromPosition: number, signal?: AbortSignal): AsyncIterable<StoredLine<Fact>>;
}

/** Shared physical store implemented by Cloud PostgreSQL and Desktop SQLite.
 * Turn attempt rows are recovery ownership, not a parallel semantic journal;
 * their admission/settlement must commit with the corresponding Session fact
 * transition. */
export interface RuntimeSessionStore<TView = unknown> extends RuntimeSessionJournal<TView> {
  /** Required by production Cloud/Desktop stores. Minimal in-memory lifecycle
   * stores used outside physical execution may omit this capability. */
  loadProgramCursor?(sessionId: string, callId: string): Promise<ProgramCursor | undefined>;
  readonly dispatchHostOperation?: RuntimeHostOperationStore["dispatchHostOperation"];
  readonly settleHostOperation?: RuntimeHostOperationStore["settleHostOperation"];
  readonly loadHostOperation?: RuntimeHostOperationStore["loadHostOperation"];
  createSession(input: CreateRuntimeSessionInput): Promise<void> | void;
  appendWithTurnAttempt(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    attempt: RuntimeTurnAttemptRecord,
  ): Promise<AppendCommitResult<TView>>;
  appendWithTurnAttemptSettlement(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    settlement: RuntimeTurnAttemptSettlement,
  ): Promise<AppendCommitResult<TView>>;
  appendForTurnAttempt(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    ownership: RuntimeTurnAttemptOwnership,
    delivery?: RuntimeMailboxDelivery,
  ): Promise<AppendCommitResult<TView>>;
  /**
   * Append the terminal semantic decision made after physical recovery was
   * refused. The store must prove that `ownership` is still the latest attempt,
   * that it is interrupted, and that no replacement attempt was admitted.
   */
  appendAfterTurnAttemptInterruption(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    ownership: RuntimeTurnAttemptOwnership,
  ): Promise<AppendCommitResult<TView>>;
  appendWithContextCheckpoint?(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    checkpoint: RuntimeContextCheckpointRecord,
  ): Promise<AppendCommitResult<TView>>;
}
