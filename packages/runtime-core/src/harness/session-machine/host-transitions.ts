import type { ExecutionEnvironment } from "../../context/environment.js";
import { EXECUTION_CONTRACT_REVISION } from "../../execution/contract.js";
import type { AuthorizationMode } from "../../execution/policy/authorization-mode.js";
import type { RuntimeTurnAttemptSession } from "../../execution/session/session.js";
import type { ProgramCursor } from "../../hosts/fenced/storage.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type {
  ErrorInfo,
  JsonObject,
  JsonValue,
  ModelToolOutput,
  ValueReference,
} from "../../protocol/session-events/index.js";
import type { SessionView } from "../../protocol/session-projection/index.js";
import { callModelRun, isDispatchableCall, isProgramCall } from "../../protocol/session-projection/selectors.js";
import {
  executionPermit,
  type ExecutionPlan,
  type ExecutionPermit,
  type ExecutionPolicyDecision,
} from "../../tools/permit.js";
import { callRequested, callSettled, toJsonValue } from "../call-facts.js";
import { planExecution, resumeApprovedExecution, settleExecutionAttempt } from "./attempts.js";
import { commitTransitions, transition } from "./commit.js";
import type { Transition } from "./commit.js";
import { claimEffect, settleEffect, dispatchEffect, type ClaimEffectResult } from "./effects.js";
import { requestRun, startRun, retryRun, recordRun, type RuntimeModelRunResult } from "./runs.js";
import { completeTaskAssignment } from "./tasks.js";
import { receiveTaskMessages, steer } from "./transitions.js";

export interface RuntimeCallExecutionInput {
  readonly callId: string;
  /** Kernel-owned identity. Omitted only for the first Attempt of a Call. */
  readonly attemptId?: string;
  /** Kernel-owned identity. Omitted only for the first Effect of a Call. */
  readonly effectId?: string;
  readonly authority: unknown;
  readonly action: unknown;
  readonly effectClass: "read" | "write" | "destructive" | "unknown";
  readonly operationId: string;
  readonly policy: string;
}

export interface RuntimeCallExecutionSettlement {
  readonly physicalOutcome?: "completed" | "failed" | "unknown";
  readonly callId: string;
  readonly attemptId?: string;
  readonly effectId?: string;
  readonly outcome: "completed" | "failed" | "interrupted" | "sandbox-denied" | "unknown";
  readonly output?: unknown;
  readonly error?: ErrorInfo;
  readonly violation?: JsonValue;
  readonly requiredAuthorityDigest?: string;
  readonly modelOutput?: ModelToolOutput;
  readonly modelOutputRef?: ValueReference;
  readonly resultProviderOptions?: JsonObject;
}

function requireExecutionInputMatchesAttempt(view: SessionView, attemptId: string, input: RuntimeCallExecutionInput) {
  const attempt = view.attempts[attemptId];
  if (attempt?.status !== "running" || attempt.callId !== input.callId) {
    throw new Error(`Attempt ${attemptId} is not the running owner of Call ${input.callId}`);
  }
  const plan = attempt.plan;
  if (
    canonicalDigest(input.action) !== plan.actionDigest ||
    canonicalDigest(input.authority) !== plan.authorityDigest ||
    input.policy !== plan.policyRevision ||
    input.operationId !== plan.operationId ||
    input.effectClass !== plan.effectClass
  ) {
    throw new Error(`Attempt ${attemptId} does not match its persisted execution plan`);
  }
  return attempt;
}

function isoNow(): string {
  return new Date().toISOString();
}

/**
 * The shared semantic writer around one physical Turn attempt. AI SDK hooks,
 * Cloud and Desktop call this class; hosts must not invent their own ModelRun,
 * Call, approval, Attempt or Effect lifecycle.
 */
export class HostTransitions {
  constructor(
    private readonly session: RuntimeTurnAttemptSession,
    readonly turnId: string,
    readonly turnAttemptEpoch: number,
    readonly catalogRevision: string,
    readonly policyRevision: string,
    readonly sandboxProfile: string,
    readonly workspaceGeneration: string,
    readonly authorizationMode: AuthorizationMode,
    readonly environment: ExecutionEnvironment,
  ) {}

  get sessionId() {
    return this.session.sessionId;
  }

  private hostCapabilityDigest() {
    return canonicalDigest({
      executionContractRevision: EXECUTION_CONTRACT_REVISION,
      environment: this.environment,
      policyRevision: this.policyRevision,
      sandboxProfile: this.sandboxProfile,
    });
  }

  private executionPlan(view: SessionView, input: RuntimeCallExecutionInput) {
    return {
      sessionId: this.session.sessionId,
      turnId: this.turnId,
      modelRunId: callModelRun(view, view.calls[input.callId]!) ?? null,
      action: input.action,
      authority: input.authority,
      callId: input.callId,
      policyRevision: input.policy,
      sandboxProfile: this.sandboxProfile,
      workspaceGeneration: this.workspaceGeneration,
      operationId: input.operationId,
      effectClass: input.effectClass,
      hostCapabilityDigest: this.hostCapabilityDigest(),
      executionContractRevision: EXECUTION_CONTRACT_REVISION,
      authorizationMode: this.authorizationMode,
      environment: this.environment,
    } satisfies ExecutionPlan;
  }

  applyTurnInput(
    position: number,
    input:
      | { readonly type: "receive-task-messages"; readonly deliveryIds: readonly string[] }
      | {
          readonly type: "apply-steering";
          readonly deliveryIds: readonly string[];
          readonly callIds: readonly string[];
          readonly interactionIds: readonly string[];
        },
  ) {
    return this.session.transition(
      { at: isoNow(), commitId: `${this.turnId}:input:${canonicalDigest(input)}` },
      (view) => {
        if (view.position !== position) return { replayOf: this.turnId };
        return input.type === "receive-task-messages"
          ? receiveTaskMessages(view, this.turnId, input.deliveryIds)
          : steer(view, { ...input, turnId: this.turnId });
      },
    );
  }

  modelRunId(stepNumber: number): string {
    return `${this.turnId}:model:${stepNumber}`;
  }

  attemptId(callId: string, ordinal = 1): string {
    const base = `${callId}:attempt:${this.turnAttemptEpoch}`;
    return ordinal === 1 ? base : `${base}:${ordinal}`;
  }

  effectId(callId: string, ordinal = 1): string {
    const base = `${callId}:effect:${this.turnAttemptEpoch}`;
    return ordinal === 1 ? base : `${base}:${ordinal}`;
  }

  beginModelRun(input: {
    readonly continuation?: number;
    readonly stepNumber: number;
    readonly settingsRevision: number;
    readonly modelId: string;
    readonly at?: string;
  }) {
    const modelRunId = this.modelRunId(input.stepNumber);
    return this.session.transition({ at: input.at ?? isoNow(), commitId: `${modelRunId}:started` }, (view) => {
      const existing = view.modelRuns[modelRunId];
      if (existing !== undefined) {
        if (
          "turnId" in existing.owner &&
          existing.owner.turnId === this.turnId &&
          existing.settingsRevision === input.settingsRevision &&
          existing.modelId === input.modelId
        ) {
          return { replayOf: modelRunId };
        }
        throw new Error("ModelRun identity was reused with different settings");
      }
      return transition([
        ...requestRun({
          modelRunId,
          owner: { turnId: this.turnId },
          ...(input.continuation === undefined
            ? {}
            : { continuation: { reason: "length", ordinal: input.continuation } as const }),
          settingsRevision: input.settingsRevision,
        }),
        ...startRun({ attempt: 0, modelId: input.modelId, modelRunId }),
      ]);
    });
  }

  /**
   * Fence an interrupted physical provider attempt and start the next attempt
   * of the same logical ModelRun. A replacement Turn attempt must never mint a
   * second ModelRun identity for work already requested by the kernel.
   */
  resumeModelRun(input: {
    readonly modelRunId: string;
    readonly attempt: number;
    readonly modelId: string;
    readonly error: ErrorInfo;
    readonly at?: string;
  }) {
    return this.session.transition(
      { at: input.at ?? isoNow(), commitId: `${input.modelRunId}:attempt:${input.attempt}:started` },
      (view) => {
        const run = view.modelRuns[input.modelRunId];
        if (run === undefined || !("turnId" in run.owner) || run.owner.turnId !== this.turnId) {
          throw new Error(`ModelRun ${input.modelRunId} does not belong to Turn ${this.turnId}`);
        }
        if (run.status === "settled") return { replayOf: input.modelRunId };
        if (run.status === "requested") {
          if (input.attempt !== 0) {
            throw new Error(`ModelRun ${input.modelRunId} requested attempt must start at 0`);
          }
          return transition([
            ...startRun({
              attempt: 0,
              modelId: input.modelId,
              modelRunId: input.modelRunId,
            }),
          ]);
        }
        if (run.status !== "running" || run.attempt === undefined) {
          throw new Error(`ModelRun ${input.modelRunId} has no interrupted running attempt`);
        }
        if (input.attempt !== run.attempt + 1) {
          throw new Error(`ModelRun ${input.modelRunId} retry ${input.attempt} does not follow attempt ${run.attempt}`);
        }
        return transition([
          ...retryRun({
            attempt: run.attempt,
            error: input.error,
            modelRunId: input.modelRunId,
          }),
          ...startRun({
            attempt: input.attempt,
            modelId: input.modelId,
            modelRunId: input.modelRunId,
          }),
        ]);
      },
    );
  }

  recordModelRun(input: RuntimeModelRunResult & { readonly at?: string }) {
    const modelRunId = this.modelRunId(input.stepNumber);
    return this.session.transition({ at: input.at ?? isoNow(), commitId: `${modelRunId}:settled` }, (view) => {
      return recordRun(view, modelRunId, this.catalogRevision, input);
    });
  }

  startCallExecution(input: RuntimeCallExecutionInput & { readonly at?: string }) {
    return this.planCallExecution({ ...input, decision: { type: "allow", policy: input.policy } });
  }

  /** Persist the shared policy decision before any Host executor is invoked. */
  async planCallExecution(
    input: RuntimeCallExecutionInput & {
      readonly decision: ExecutionPolicyDecision;
      readonly at?: string;
    },
  ) {
    const attemptId = input.attemptId ?? this.attemptId(input.callId);
    const approvalAcceptedAtPlanStart =
      input.decision.type === "approval" &&
      (await this.session.load()).view.interactions[input.decision.interactionId]?.outcome === "accepted";
    const commitId =
      input.decision.type === "approval"
        ? approvalAcceptedAtPlanStart
          ? `${attemptId}:approved-execution-planned`
          : `${input.decision.interactionId}:approval-opened`
        : `${attemptId}:${input.decision.type}:planned`;
    return this.session.transition({ at: input.at ?? isoNow(), commitId }, (view) => {
      const existing = view.attempts[attemptId];
      if (existing?.callId === input.callId) {
        return { replayOf: attemptId };
      }
      if (existing !== undefined) throw new Error(`Attempt ${attemptId} is already terminal`);
      const plan = this.executionPlan(view, input);
      if (input.decision.type === "approval") {
        const exact = view.interactions[input.decision.interactionId];
        if (exact?.status === "open") return { replayOf: exact.interactionId };
        if (exact?.outcome === "accepted") {
          if (
            !exact.approvalPlan ||
            input.policy !== this.policyRevision ||
            exact.approvalPlan.hostCapabilityDigest !== this.hostCapabilityDigest() ||
            exact.approvalPlan.executionContractRevision !== EXECUTION_CONTRACT_REVISION ||
            exact.approvalPlan.operationId !== input.operationId
          )
            throw new Error("Approved execution no longer matches the active security contract");
          if (exact.approvalPlan.workspaceGeneration !== this.workspaceGeneration) {
            return planExecution(view, {
              attemptId,
              turnAttemptEpoch: this.turnAttemptEpoch,
              plan,
              decision: {
                type: "deny",
                policy: this.policyRevision,
                reason: "Workspace changed after approval. Request a new action.",
              },
            });
          }
          // Another physical owner may accept the Interaction after the
          // pre-read above. Do not publish Attempt facts under the stable
          // approval-opening commit identity; the next plan pass resumes it
          // under the Attempt-owned identity.
          if (!approvalAcceptedAtPlanStart) return { replayOf: exact.interactionId };
          return resumeApprovedExecution(view, {
            attemptId,
            callId: input.callId,
            turnAttemptEpoch: this.turnAttemptEpoch,
          });
        }
        if (input.policy !== this.policyRevision) {
          throw new Error(
            `Call ${input.callId} policy revision ${input.policy} does not match current revision ${this.policyRevision}`,
          );
        }
        return planExecution(view, {
          attemptId,
          decision: input.decision,
          plan,
          turnAttemptEpoch: this.turnAttemptEpoch,
        });
      }
      if (input.decision.type === "permission-grant") {
        const exact = view.interactions[input.decision.interactionId];
        if (exact?.status === "open") return { replayOf: exact.interactionId };
      }
      if (input.policy !== this.policyRevision) {
        throw new Error(
          `Call ${input.callId} policy revision ${input.policy} does not match current revision ${this.policyRevision}`,
        );
      }
      return planExecution(view, {
        attemptId,
        decision: input.decision,
        plan,
        turnAttemptEpoch: this.turnAttemptEpoch,
      });
    });
  }

  async claimCallEffect(
    input: RuntimeCallExecutionInput & { readonly effectInput: unknown; readonly at?: string },
  ): Promise<ClaimEffectResult> {
    const projection = await this.session.load();
    const claimed = claimEffect(projection.view, {
      attemptId: input.attemptId ?? this.attemptId(input.callId),
      callId: input.callId,
      effectClass: input.effectClass,
      effectId: input.effectId ?? this.effectId(input.callId),
      effectInput: input.effectInput,
      operationId: input.operationId,
    });
    if (claimed.type !== "claimed") return claimed;
    requireExecutionInputMatchesAttempt(projection.view, input.attemptId ?? this.attemptId(input.callId), input);
    const result = await this.session.transition(
      { at: input.at ?? isoNow(), commitId: `${input.effectId ?? this.effectId(input.callId)}:claimed` },
      (view) => {
        requireExecutionInputMatchesAttempt(view, input.attemptId ?? this.attemptId(input.callId), input);
        const current = claimEffect(view, {
          attemptId: input.attemptId ?? this.attemptId(input.callId),
          callId: input.callId,
          effectClass: input.effectClass,
          effectId: input.effectId ?? this.effectId(input.callId),
          effectInput: input.effectInput,
          operationId: input.operationId,
        });
        if (current.type !== "claimed") return { replayOf: current.effectId };
        if (view.calls[input.callId]?.executionOwner !== "runtime")
          throw new Error("Only runtime calls claim physical effects");
        return current.transition;
      },
    );
    if (result.type !== "replayed") return claimed;
    const current = claimEffect((await this.session.load()).view, {
      attemptId: input.attemptId ?? this.attemptId(input.callId),
      callId: input.callId,
      effectClass: input.effectClass,
      effectId: input.effectId ?? this.effectId(input.callId),
      effectInput: input.effectInput,
      operationId: input.operationId,
    });
    return current;
  }

  async permitCallExecution(input: RuntimeCallExecutionInput): Promise<ExecutionPermit> {
    const { view } = await this.session.load();
    const attemptId = input.attemptId ?? this.attemptId(input.callId);
    requireExecutionInputMatchesAttempt(view, attemptId, input);
    if (view.attempts[attemptId]?.plan.hostCapabilityDigest !== this.hostCapabilityDigest())
      throw new Error("Execution authority changed before physical dispatch");
    return executionPermit(view, attemptId, input.effectId ?? this.effectId(input.callId));
  }

  async dispatchCallEffect(
    input: RuntimeCallExecutionInput & { readonly at?: string },
    evidence: {
      readonly hostExecutionId: string;
      readonly hostIncarnation: string;
      readonly hostCapabilityDigest: string;
    },
  ) {
    const effectId = input.effectId ?? this.effectId(input.callId);
    return this.session.transition({ at: input.at ?? isoNow(), commitId: `${effectId}:started` }, (view) => {
      const effect = view.effects[effectId];
      if (effect?.status === "dispatched") return { replayOf: effectId };
      const attempt = requireExecutionInputMatchesAttempt(view, input.attemptId ?? this.attemptId(input.callId), input);
      if (evidence.hostCapabilityDigest !== attempt.plan.hostCapabilityDigest) {
        throw new Error("host start evidence does not match the frozen capability");
      }
      return dispatchEffect(view, effectId, evidence);
    });
  }

  settleCallExecution(input: RuntimeCallExecutionSettlement & { readonly at?: string }) {
    const attemptId = input.attemptId ?? this.attemptId(input.callId);
    const effectId = input.effectId ?? this.effectId(input.callId);
    return this.session.transition({ at: input.at ?? isoNow(), commitId: `${attemptId}:settled` }, (view) => {
      if (view.attempts[attemptId]?.status === "settled") return { replayOf: attemptId };
      const effect = view.effects[effectId];
      const effectTransition: Transition | undefined =
        effect?.status === "claimed" || effect?.status === "dispatched"
          ? settleEffect(
              view,
              effectId,
              input.physicalOutcome ??
                (input.outcome === "completed" ? "completed" : input.outcome === "unknown" ? "unknown" : "failed"),
              {
                error: input.error,
                result: input.output === undefined ? undefined : toJsonValue(input.output),
              },
            )
          : undefined;
      const attemptTransition = settleExecutionAttempt(view, attemptId, {
        error: input.error,
        outcome: input.outcome,
        output: input.output === undefined ? undefined : toJsonValue(input.output),
        requiredAuthorityDigest: input.requiredAuthorityDigest,
        modelOutput: input.modelOutput,
        modelOutputRef: input.modelOutputRef,
        resultProviderOptions: input.resultProviderOptions,
        violation: input.violation,
      });
      return transition(
        commitTransitions(effectTransition === undefined ? [attemptTransition] : [effectTransition, attemptTransition]),
      );
    });
  }

  loadProgramCursor(callId: string) {
    return this.session.loadProgramCursor(callId);
  }

  requestProgramCalls(programCursor: ProgramCursor, requests: readonly Parameters<typeof callRequested>[0][]) {
    const parentId = programCursor.callId;
    const commitId = requests[0]!.callId + ":requested";
    return this.session.transition({ at: isoNow(), commitId, programCursor }, (view) => {
      const parent = view.calls[parentId];
      if (!parent || !isDispatchableCall(parent) || requests.some((child) => view.calls[child.callId])) {
        throw new Error("Program no longer owns this batch");
      }
      return transition(requests.map(callRequested));
    });
  }

  /** Provider-owned results and pre-execution denials have no Runtime Attempt or Effect. */
  settleCallWithoutExecution(
    input: Omit<RuntimeCallExecutionSettlement, "outcome"> & {
      readonly outcome: "completed" | "failed" | "rejected";
      readonly at?: string;
      readonly reason?: string;
      readonly source: "policy" | "journal-native";
    },
  ) {
    return this.session.transition(
      { at: input.at ?? isoNow(), commitId: `${input.callId}:settled-without-runtime-execution` },
      (view) => {
        const call = view.calls[input.callId];
        if (call?.status === "settled") return { replayOf: input.callId };
        if (call === undefined) throw new Error(`Call ${input.callId} does not exist`);
        if (Object.values(view.attempts).some((attempt) => attempt.callId === input.callId)) {
          throw new Error(`Call ${input.callId} already has a Runtime Attempt`);
        }
        if (call.executionOwner !== "runtime" || (input.outcome === "completed" && input.source !== "journal-native")) {
          throw new Error(`Runtime Call ${input.callId} cannot complete without execution`);
        }
        const completion =
          call.taskId && isProgramCall(call)
            ? completeTaskAssignment(view, {
                taskId: call.taskId,
                deliveryId: canonicalDigest({ taskId: call.taskId, callId: call.callId }),
                result:
                  input.outcome === "completed"
                    ? {
                        outcome: "completed",
                        output: input.modelOutput?.type === "text" ? input.modelOutput.value : input.modelOutput,
                      }
                    : {
                        outcome: "failed",
                        error: input.error ?? { code: "PROGRAM_FAILED", message: input.reason ?? "Workflow failed" },
                      },
              }).events
            : [];
        return transition([
          ...completion,
          callSettled({
            callId: input.callId,
            error: input.error,
            modelOutput: input.modelOutput,
            modelOutputRef: input.modelOutputRef,
            outcome: input.outcome,
            output: input.output,
            reason: input.reason,
            resultProviderOptions: input.resultProviderOptions,
          }),
        ]);
      },
    );
  }
}
