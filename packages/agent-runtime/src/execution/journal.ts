import type { RuntimeContextCheckpointWrite } from "../context/history.js";
import type { CommitLine, ErrorInfo, Fact, StoredLine } from "../protocol/session-events/index.js";
import type { PersistedTurnRecoverySnapshot } from "../session/recovery/checkpoint.js";

/** LISTEN/EventTarget is a latency hint; a bounded rescan recovers its final lost wake without a later commit. */
export const RUNTIME_SESSION_COMMIT_RESCAN_MS = 15_000;

export interface RuntimeSessionCommit {
  /** Stable across retries of this logical write. */
  readonly commitId: string;
  /** Canonical digest of `line`. A stale writer recomputes on the latest position. Reusing an id with different content at the current position fails. */
  readonly digest: string;
  readonly line: CommitLine<Fact>;
}

export interface RuntimeSessionProjection<TView = unknown> {
  readonly sessionId: string;
  readonly position: number;
  readonly view: TView;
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

export type RuntimeTurnAttemptOperation = "delivery" | "interaction-response" | "regenerate" | "recovery";

export type RuntimeTurnAttemptStatus =
  | "preparing"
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
  readonly ownerToken: string;
  readonly historyRevision: number;
  readonly settingsRevision: number;
  readonly nextSettingsRevision: number;
  readonly workspaceGeneration: string;
  readonly status: "preparing" | "running";
  readonly startedAt: string;
  readonly recoverySnapshot?: PersistedTurnRecoverySnapshot;
}

export interface RuntimeTurnAttemptSettlement {
  readonly turnId: string;
  readonly attemptEpoch: number;
  readonly status: Exclude<RuntimeTurnAttemptStatus, "preparing" | "running">;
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
  load(sessionId: string): Promise<RuntimeSessionProjection<TView>>;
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
