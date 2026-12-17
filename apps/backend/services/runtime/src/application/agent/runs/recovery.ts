import type { ReasoningEffort } from "@repo/platform-client";
import {
  canonicalDigest,
  TurnAbortError,
  RuntimeTurnAttemptOwnershipConflictError,
  SessionRecovery,
  normalizePersistedTurnPluginSnapshot,
  type AuthorizationMode,
  type PersistedTurnRecoverySnapshot,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
} from "@repo/runtime-core";

import { ConflictError } from "../../errors.js";
import type { Sessions } from "../../session-runtime.js";
import { matchesModel, type RuntimeProviderCapability, type TurnCapabilities } from "./capabilities.js";
import type {
  Delegations,
  RunControllers,
  AttemptStore,
  RunLeaseToken,
  AgentRunOperation,
  ClaimedSessionTurn,
  CloudRecoveryClaim,
  TurnRecoveryBoundary,
} from "./ports.js";
import type { TurnHost } from "./turn-host.js";

export interface ClaimedAgentRunExecution {
  claim: ClaimedSessionTurn;
  capabilities: TurnCapabilities;
  signal: AbortSignal;
  turnHost: TurnHost;
  resume?: {
    boundary: Extract<CloudRecoveryClaim, { state: "claimed" }>["boundary"];
  };
}

export interface WakeSessionTurnDependencies {
  claim: AttemptStore["claimCloudTurnRecovery"];
  resume: (
    recovery: Extract<CloudRecoveryClaim, { state: "claimed" }>,
    turnHost: TurnHost,
    deps?: ClaimedRecoveryDependencies,
  ) => Promise<void>;
  settleInterrupted: AttemptStore["settleInterruptedTurnRecovery"];
}

export interface ClaimedRecoveryDependencies {
  register: RunControllers["registerRunController"];
  assertLease: AttemptStore["assertRunLease"];
  getSession: Sessions["getSessionRecord"];
  getRun: AttemptStore["getAgentRunById"];
  renewCapabilities(
    boundary: Pick<TurnRecoveryBoundary, "snapshot" | "sessionId" | "turnId">,
    signal: AbortSignal,
  ): Promise<TurnCapabilities>;
  start(execution: ClaimedAgentRunExecution): void;
  settle: AttemptStore["settleSessionTurnAttempt"];
  release(token: RunLeaseToken): Promise<void>;
}

export function providerResumeBinding(provider: RuntimeProviderCapability) {
  return {
    id: provider.id,
    model: provider.model,
    baseUrl: provider.baseUrl,
    contextWindow: provider.contextWindow,
    maxOutputTokens: provider.maxOutputTokens,
    supportsImageInput: provider.supportsImageInput,
    providerKind: provider.providerKind,
  };
}

export function cloudRecoverySnapshot(input: {
  readonly operation: Exclude<AgentRunOperation, "recovery">;
  readonly capabilities: TurnCapabilities;
  readonly activeSkillName: string | null;
}): PersistedTurnRecoverySnapshot {
  return {
    execution: {
      operation: input.operation === "regenerate-message" ? "regenerate" : "delivery",
      pluginActivations: input.capabilities.plugins.plugins.map(({ activation }) => activation),
      contextSourceDigest: cloudContextSourceDigest(input.capabilities),
      activeSkillName: input.activeSkillName,
      clientCapabilities: input.capabilities.client,
      instructions: null,
      providerBinding: providerResumeBinding(input.capabilities.provider),
    },
  };
}

export function cloudContextSourceDigest(capabilities: TurnCapabilities): string {
  const pluginProjection = normalizePersistedTurnPluginSnapshot(capabilities.plugins).plugins;
  return canonicalDigest({
    client: capabilities.client ?? null,
    memories: capabilities.memories,
    plugins: pluginProjection,
    skills: capabilities.skills,
  });
}

export function createRecovery(
  { getSessionRecord }: Pick<Sessions, "getSessionRecord">,
  {
    claimCloudTurnRecovery,
    settleInterruptedTurnRecovery,
    assertRunLease,
    getAgentRunById,
    settleSessionTurnAttempt,
  }: Pick<
    AttemptStore,
    | "claimCloudTurnRecovery"
    | "settleInterruptedTurnRecovery"
    | "assertRunLease"
    | "getAgentRunById"
    | "settleSessionTurnAttempt"
  >,
  { registerRunController, releaseRun }: Pick<RunControllers, "registerRunController" | "releaseRun">,
  { delegationRootSessionId, canvasTurnActor }: Pick<Delegations, "delegationRootSessionId" | "canvasTurnActor">,
  startClaimedAgentRun: ClaimedRecoveryDependencies["start"],
  track: (turnHost: TurnHost, operation: Promise<void>) => void,
) {
  const wakeSessionTurnDefaults: WakeSessionTurnDependencies = {
    claim: claimCloudTurnRecovery,
    resume: resumeClaimedAgentRun,
    settleInterrupted: settleInterruptedTurnRecovery,
  };

  async function wakeSessionTurn(
    runId: string,
    turnHost: TurnHost,
    deps: WakeSessionTurnDependencies = wakeSessionTurnDefaults,
  ) {
    const claim = await deps.claim(runId);
    if (claim?.state === "claimed") {
      track(
        turnHost,
        deps.resume(claim, turnHost).catch((error) => turnHost.logger.error({ err: error, runId }, "Turn wake failed")),
      );
    } else if (claim?.state === "interrupted") {
      try {
        await deps.settleInterrupted(claim);
      } catch (error) {
        if (!(error instanceof RuntimeTurnAttemptOwnershipConflictError)) throw error;
      }
    }
  }

  const REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  const AUTHORIZATION_MODES = new Set<AuthorizationMode>(["ask-for-approval", "risk-based-approval", "full-access"]);

  function claimedRecoveryDefaults(turnHost: TurnHost): ClaimedRecoveryDependencies {
    return {
      register: registerRunController,
      assertLease: assertRunLease,
      getSession: getSessionRecord,
      getRun: getAgentRunById,
      renewCapabilities: async (boundary, signal) => {
        const ownerSessionId = await delegationRootSessionId(boundary.sessionId);
        return turnHost.renew(
          ownerSessionId,
          boundary.snapshot.execution.providerBinding.id,
          signal,
          await canvasTurnActor(ownerSessionId, boundary.sessionId, boundary.turnId),
        );
      },
      start: startClaimedAgentRun,
      settle: settleSessionTurnAttempt,
      release: releaseRun,
    };
  }

  /** Re-enter only a transactionally claimed physical attempt. Secret-bearing
   * capabilities are renewed through Chat's workload-authenticated owner map. */
  async function resumeClaimedAgentRun(
    recovery: Extract<CloudRecoveryClaim, { state: "claimed" }>,
    turnHost: TurnHost,
    deps: ClaimedRecoveryDependencies = claimedRecoveryDefaults(turnHost),
  ): Promise<void> {
    const { token, boundary, modelRunSettings } = recovery;
    let signal: AbortSignal | undefined;
    try {
      signal = deps.register(token);
      await deps.assertLease(token);
      signal.throwIfAborted();
      const execution = boundary.snapshot.execution;
      if (!boundary.provisional && boundary.compactorVersion !== RUNTIME_CONTEXT_PROJECTION_VERSION) {
        throw new Error("turn recovery compactor version no longer matches its recovery boundary");
      }
      if (
        modelRunSettings.revision !== boundary.settingsRevision ||
        !matchesModel(execution.providerBinding, modelRunSettings)
      )
        throw new Error("turn recovery provider binding differs from the captured settings revision");
      if (!REASONING_EFFORTS.has(modelRunSettings.reasoningEffort)) {
        throw new Error("turn recovery contains an invalid reasoning effort");
      }
      if (!AUTHORIZATION_MODES.has(modelRunSettings.authorizationMode)) {
        throw new Error("turn recovery contains an invalid authorization mode");
      }
      const [session, renewedCapabilities, run] = await Promise.all([
        deps.getSession(boundary.sessionId),
        deps.renewCapabilities(boundary, signal),
        deps.getRun(token.runId),
      ]);
      signal.throwIfAborted();
      const capabilities: TurnCapabilities = {
        ...renewedCapabilities,
        ...(execution.clientCapabilities ? { client: execution.clientCapabilities } : {}),
      };
      if (!run || run.sessionId !== boundary.sessionId) {
        throw new Error("turn recovery run no longer matches its recovery boundary");
      }
      if (run.status === "cancelling") throw new TurnAbortError("user-cancelled");
      SessionRecovery.validateCapabilities(boundary.snapshot, {
        contextSourceDigest: cloudContextSourceDigest(capabilities),
        providerBinding: providerResumeBinding(capabilities.provider),
      });
      deps.start({
        capabilities,
        signal,
        claim: {
          acquired: true,
          session,
          token,
          startedAt: run.startedAt,
          modelRunSettings,
          historyRevision: boundary.historyRevision,
          recoverySnapshot: boundary.snapshot,
        },
        turnHost,
        resume: { boundary },
      });
    } catch (error) {
      await closeClaimOnError(token, signal?.aborted ? signal.reason : error, deps);
    }
  }

  /** Before the actor opens, the claimant already owns cancellation and lease cleanup. */
  async function closeClaimOnError(
    token: RunLeaseToken,
    error: unknown,
    deps: Pick<ClaimedRecoveryDependencies, "settle" | "release"> = {
      settle: settleSessionTurnAttempt,
      release: releaseRun,
    },
  ) {
    try {
      if (
        error instanceof RuntimeTurnAttemptOwnershipConflictError ||
        (error instanceof ConflictError && error.code === "run_lease_lost") ||
        (error instanceof TurnAbortError && error.kind === "ownership-lost")
      )
        return;
      if (!(error instanceof TurnAbortError && error.kind === "user-cancelled")) {
        try {
          await deps.settle(token, { status: "failed", error });
        } catch (settlementError) {
          // Stop can acquire the row lock just before failure settlement.
          if (!(settlementError instanceof TurnAbortError && settlementError.kind === "user-cancelled"))
            throw settlementError;
          await deps.settle(token, { status: "cancelled", reason: settlementError.kind });
          return;
        }
        throw error;
      }
      await deps.settle(token, { status: "cancelled", reason: error.kind });
    } finally {
      await deps.release(token);
    }
  }

  return { wakeSessionTurn, resumeClaimedAgentRun, closeClaimOnError };
}
