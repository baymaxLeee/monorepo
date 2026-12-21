import type { PersistedTurnPluginSnapshot, ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import type {
  TurnSubmission,
  RecoveryClaim,
  PersistedTurnRecoverySnapshot,
  TurnRecovery,
  TurnRecoveryBoundary as RecoveryBoundary,
  ContextProjectionBinding,
} from "@repo/runtime-core";

import type { ModelRunSettings } from "../../model-run-settings.js";
import type { SessionRecord } from "../../session-runtime.js";
export interface RunLeaseToken {
  readonly sessionId: string;
  readonly runId: string;
  readonly attemptEpoch: bigint;
}

export type AgentRunOperation = TurnSubmission["operation"] | "recovery";

export type TurnRecoveryBoundary = RecoveryBoundary<bigint>;

export type CloudRecoveryClaim = RecoveryClaim<
  RunLeaseToken,
  {
    boundary: TurnRecovery<bigint>;
    modelRunSettings: ModelRunSettings;
  }
>;

export interface ClaimedSessionTurn {
  readonly session: SessionRecord;
  readonly token: RunLeaseToken;
  readonly startedAt: string;
  readonly historyRevision: number;
  readonly modelRunSettings: ModelRunSettings;
  readonly acquired: true;
  readonly recoverySnapshot: PersistedTurnRecoverySnapshot;
}

export interface AttemptStore {
  claimSessionTurn(
    input: Omit<TurnSubmission, "deliveryId"> & {
      readonly session: SessionRecord;
      readonly requestId: string;
      readonly recoverySnapshot: PersistedTurnRecoverySnapshot;
    },
  ): Promise<
    | ClaimedSessionTurn
    | {
        acquired: false;
        runId: string;
        attemptEpoch: bigint;
        streaming: boolean;
      }
  >;
  bootCloudTurn<
    T extends {
      snapshot: PersistedTurnRecoverySnapshot;
    },
  >(
    sessionId: string,
    prepare: (session: SessionRecord) => Promise<T>,
    resume: (turnId: string) => Promise<void>,
  ): Promise<{
    claim: ClaimedSessionTurn;
    prepared: T;
  } | null>;
  settleSessionTurnAttempt(
    token: RunLeaseToken,
    input:
      | {
          readonly status: "failed";
          readonly error: unknown;
        }
      | {
          readonly status: "cancelled";
          readonly reason: string;
        },
  ): Promise<void>;
  listPendingSessions(): Promise<
    Array<{
      id: string;
    }>
  >;
  claimCloudTurnRecovery(runId: string): Promise<CloudRecoveryClaim | null>;
  settleInterruptedTurnRecovery(
    recovery: Extract<
      CloudRecoveryClaim,
      {
        state: "interrupted";
      }
    >,
  ): Promise<void>;
  getAgentRunById(
    runId: string,
    sessionId?: string,
  ): Promise<{
    id: string;
    sessionId: string;
    status: string;
    attemptEpoch: bigint;
    startedAt: string;
    completedAt: string | null;
  } | null>;
  readAgentRunPluginSnapshot(token: RunLeaseToken): Promise<PersistedTurnPluginSnapshot | null>;
  persistAgentRunPluginSnapshot(
    token: RunLeaseToken,
    resolved: ResolvedTurnPluginSnapshot,
  ): Promise<PersistedTurnPluginSnapshot>;
  latestTurnRecoveryBoundary(sessionId: string, turnId: string): Promise<TurnRecoveryBoundary>;
  persistTurnRecoveryBoundary(
    token: RunLeaseToken,
    input: Omit<TurnRecoveryBoundary, "turnId" | "attemptEpoch" | "settingsRevision" | "modelRunId"> & {
      modelRunId?: string | null;
    },
  ): Promise<TurnRecoveryBoundary>;
  currentModelRunSettings(token: RunLeaseToken, revision?: number): Promise<ModelRunSettings>;
  assertRunLease(token: RunLeaseToken): Promise<void>;
}
export interface RunControllers {
  registerRunController(token: RunLeaseToken): AbortSignal;
  abortRun(token: RunLeaseToken, reason: unknown): boolean;
  releaseRun(token: RunLeaseToken): Promise<void>;
  cancelRun(
    sessionId: string,
    runId: string,
  ): Promise<{
    id: string;
    sessionId: string;
    status: string;
    attemptEpoch: bigint;
    startedAt: string;
    completedAt: string | null;
  } | null>;
}
export interface Delegations {
  listDelegatedTaskWork(): Promise<
    Array<{
      parentSessionId: string;
      taskId: string;
    }>
  >;
  delegatedParent(sessionId: string): Promise<
    | {
        sessionId: string;
        taskId: string;
      }
    | undefined
  >;
  delegationRootSessionId(sessionId: string): Promise<string>;
  delegatedTreeStream(rootSessionId: string, requestSignal?: AbortSignal): Promise<Response>;
  canvasTurnActor(root: string, sessionId: string, turnId: string): Promise<string | undefined>;
}
