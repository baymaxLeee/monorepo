import type { ExecutionEnvironment } from "../context/environment.js";
import {
  executionPermit,
  type ExecutionPlan,
  type ExecutionPermit,
  type ExecutionPolicyDecision,
} from "../execution/authorization/permit.js";
import { CODEX_EXECUTION_CONTRACT_REVISION } from "../execution/contract.js";
import type { AuthorizationMode } from "../execution/policy/authorization-mode.js";
import { canonicalDigest } from "../protocol/canonical.js";
import type {
  ErrorInfo,
  Fact,
  InteractionRequest,
  JsonObject,
  JsonValue,
  ModelToolOutput,
  Usage,
  ValueReference,
} from "../protocol/session-events/index.js";
import type { SessionView } from "../protocol/session-projection/index.js";
import { callModelRun } from "../protocol/session-projection/selectors.js";
import type { RuntimeTurnAttemptSession } from "./journal-session.js";
import {
  admitClientExecution as clientExecutionTransition,
  planExecution,
  resumeApprovedExecution,
  settleExecutionAttempt,
} from "./machine/attempts.js";
import { callRequested, callSettled, toJsonObject, toJsonValue } from "./machine/call-facts.js";
import { commitTransitions, fact, transition } from "./machine/commit.js";
import type { Transition } from "./machine/commit.js";
import { claimEffect, settleEffect, dispatchEffect, type ClaimEffectResult } from "./machine/effects.js";
import { modelRunSettledFacts } from "./machine/facts.js";
import { receiveTaskMessages, steer } from "./machine/transitions.js";

export interface RuntimeRecordedCall {
  readonly callId: string;
  readonly name: string;
  readonly input: unknown;
  readonly ordinal: number;
  readonly kind?: "tool" | "agent" | "skill" | "control";
  readonly label?: string;
  readonly toolMetadata?: unknown;
  readonly executionOwner?: "runtime" | "client" | "provider";
  readonly inputSchemaInput?: unknown;
  readonly providerOptions?: unknown;
  readonly inputError?: ErrorInfo;
}

export interface RuntimeRecordedContent {
  readonly partId: string;
  readonly kind: string;
  readonly phase: string;
  readonly value?: unknown;
  readonly valueRef?: ValueReference;
  readonly mediaType?: string;
  readonly fallbackText?: string;
  readonly interrupted?: true;
  readonly ordinal?: number;
  readonly providerOptions?: unknown;
}

export interface RuntimeInteractionRequest {
  readonly interactionId: string;
  readonly call: RuntimeRecordedCall;
  readonly subjectRevision: number;
  readonly request: InteractionRequest;
}

/** Provider-owned tool execution returned atomically by the same model transport. */
export interface RuntimeProviderCallSettlement {
  readonly outcome: "completed" | "failed";
  readonly output?: unknown;
  readonly error?: ErrorInfo;
  readonly modelOutput: ModelToolOutput;
  readonly resultProviderOptions?: JsonObject;
}

/** AI SDK termination is interpreted once for both hosts. */
export function modelRunOutcome(finishReason: string): RuntimeModelRunResult["outcome"] {
  switch (finishReason) {
    case "stop":
    case "tool-calls":
    case "length":
      return "completed";
    case "interrupted":
      return "interrupted";
    default:
      return "failed";
  }
}

export interface RuntimeModelRunResult {
  readonly stepNumber: number;
  readonly finishReason?: string;
  readonly generationId?: string;
  readonly outcome: "completed" | "failed" | "interrupted" | "abandoned";
  readonly error?: ErrorInfo;
  readonly usage?: Usage;
  readonly parts?: readonly (
    | { readonly type: "content"; readonly content: RuntimeRecordedContent }
    | {
        readonly type: "call";
        readonly call: RuntimeRecordedCall;
        readonly interaction?: RuntimeInteractionRequest;
        readonly providerSettlement?: RuntimeProviderCallSettlement;
      }
  )[];
}

export interface RuntimeCallExecutionInput {
  readonly callId: string;
  /** ContextChange containing the automatic policy-review ModelRun, if any. */
  readonly policyReviewChangeId?: string;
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

function sameCall(view: SessionView, input: RuntimeRecordedCall, modelRunId: string): boolean {
  const call = view.calls[input.callId];
  return (
    call !== undefined &&
    "modelRunId" in call.owner &&
    call.owner.modelRunId === modelRunId &&
    call.capability.name === input.name &&
    call.inputDigest === canonicalInputDigest(input.input)
  );
}

function canonicalInputDigest(input: unknown): string {
  return canonicalDigest(input);
}

/**
 * The shared semantic writer around one physical Turn attempt. AI SDK hooks,
 * Cloud and Desktop call this class; hosts must not invent their own ModelRun,
 * Call, approval, Attempt or Effect lifecycle.
 */
export class SessionExecution {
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

  private hostCapabilityDigest() {
    return canonicalDigest({
      executionContractRevision: CODEX_EXECUTION_CONTRACT_REVISION,
      environment: this.environment,
      policyRevision: this.policyRevision,
      sandboxProfile: this.sandboxProfile,
    });
  }

  private executionPlan(view: SessionView, input: RuntimeCallExecutionInput, sandboxProfile = this.sandboxProfile) {
    return {
      sessionId: this.session.sessionId,
      turnId: this.turnId,
      modelRunId: callModelRun(view, view.calls[input.callId]!) ?? null,
      action: input.action,
      authority: input.authority,
      callId: input.callId,
      policyRevision: input.policy,
      sandboxProfile,
      workspaceGeneration: this.workspaceGeneration,
      operationId: input.operationId,
      effectClass: input.effectClass,
      hostCapabilityDigest: this.hostCapabilityDigest(),
      executionContractRevision: CODEX_EXECUTION_CONTRACT_REVISION,
      authorizationMode: this.authorizationMode,
      environment: this.environment,
    } satisfies ExecutionPlan;
  }

  receiveTaskMessages(deliveryIds: readonly string[]) {
    return this.session.transition(
      { at: isoNow(), commitId: `${this.turnId}:task-inbox:${canonicalDigest(deliveryIds)}` },
      (view) => receiveTaskMessages(view, this.turnId, deliveryIds),
    );
  }

  steerTurn(
    input: {
      readonly deliveryIds: readonly string[];
      readonly callIds: readonly string[];
      readonly interactionIds: readonly string[];
    },
    at = isoNow(),
  ) {
    return this.session.transition({ at, commitId: `${this.turnId}:steer:${canonicalDigest(input)}` }, (view) =>
      steer(view, { ...input, turnId: this.turnId }),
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
        fact("model.requested", {
          modelRunId,
          owner: { turnId: this.turnId },
          ...(input.continuation === undefined
            ? {}
            : { continuation: { reason: "length", ordinal: input.continuation } as const }),
          settingsRevision: input.settingsRevision,
        }),
        fact("model.started", { attempt: 0, modelId: input.modelId, modelRunId }),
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
            fact("model.started", {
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
          fact("model.retried", {
            attempt: run.attempt,
            error: input.error,
            modelRunId: input.modelRunId,
          }),
          fact("model.started", {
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
      const run = view.modelRuns[modelRunId];
      if (run?.status === "settled") return { replayOf: modelRunId };
      if (run?.status !== "running") throw new Error(`ModelRun ${modelRunId} is not running`);
      const parts = input.parts ?? [];
      const calls = parts.flatMap((part) => (part.type === "call" ? [part.call] : []));
      for (const call of calls) {
        const existing = view.calls[call.callId];
        if (existing !== undefined && !sameCall(view, call, modelRunId)) {
          throw new Error(`Call ${call.callId} was reused with different input`);
        }
      }
      const responseFacts: Fact[] = [];
      for (const part of parts) {
        if (part.type === "content") {
          const content = part.content;
          if (view.contentParts[content.partId] !== undefined) continue;
          if (content.ordinal === undefined) {
            throw new Error(`ModelRun content ${content.partId} has no response ordinal`);
          }
          responseFacts.push(
            fact("content.completed", {
              fallbackText: content.fallbackText,
              interrupted: content.interrupted,
              kind: content.kind,
              mediaType: content.mediaType,
              modelRunId,
              ordinal: content.ordinal,
              partId: content.partId,
              phase: content.phase,
              providerOptions: toJsonObject(content.providerOptions),
              value: content.value === undefined ? undefined : toJsonValue(content.value),
              valueRef: content.valueRef,
            }),
          );
          continue;
        }
        const call = part.call;
        const requested =
          view.calls[call.callId] === undefined
            ? [
                callRequested({
                  callId: call.callId,
                  capability: {
                    kind: call.kind ?? "tool",
                    name: call.name,
                    label: call.label,
                    metadata: toJsonObject(call.toolMetadata),
                  },
                  catalogRevision: this.catalogRevision,
                  executionOwner: call.executionOwner ?? "runtime",
                  input: call.input,
                  inputSchemaInput: call.inputError ? call.input : call.inputSchemaInput,
                  inputError: call.inputError,
                  ordinal: call.ordinal,
                  owner: { modelRunId },
                  providerOptions: call.providerOptions,
                }),
              ]
            : [];
        const interaction = part.interaction;
        responseFacts.push(...requested);
        const providerSettlement = part.providerSettlement;
        if (providerSettlement && call.executionOwner !== "provider") {
          throw new Error(`Call ${call.callId} returned a provider settlement but is not provider-owned`);
        }
        if (call.inputError && call.executionOwner !== "provider") {
          responseFacts.push(
            callSettled({
              callId: call.callId,
              outcome: "failed",
              error: call.inputError,
              modelOutput: { type: "error-text", value: call.inputError.message },
            }),
          );
          continue;
        }
        if (interaction !== undefined && view.interactions[interaction.interactionId] === undefined) {
          if (interaction.call.callId !== call.callId) {
            throw new Error(`Interaction ${interaction.interactionId} does not belong to Call ${call.callId}`);
          }
          if (interaction.request.kind === "approval" || interaction.request.kind === "permission-grant") {
            throw new Error("Execution approvals must be planned by the CodexToolOrchestrator");
          }
          responseFacts.push(
            fact("interaction.opened", {
              interactionId: interaction.interactionId,
              request: interaction.request,
              subject: { callId: call.callId },
              subjectRevision: interaction.subjectRevision,
            }),
          );
        }
        if (providerSettlement === undefined) continue;
        responseFacts.push(
          callSettled({
            callId: call.callId,
            error: providerSettlement.error,
            modelOutput: providerSettlement.modelOutput,
            outcome: providerSettlement.outcome,
            output: providerSettlement.output,
            resultProviderOptions: providerSettlement.resultProviderOptions,
          }),
        );
      }
      return transition([
        ...responseFacts,
        ...modelRunSettledFacts({
          error: input.error,
          finishReason: input.finishReason,
          generationId: input.generationId,
          modelRunId,
          outcome: input.outcome,
          usage: input.usage,
        }),
      ]);
    });
  }

  ensureCall(input: RuntimeRecordedCall & { readonly stepNumber: number; readonly at?: string }) {
    const modelRunId = this.modelRunId(input.stepNumber);
    return this.session.transition({ at: input.at ?? isoNow(), commitId: `${input.callId}:requested` }, (view) => {
      if (sameCall(view, input, modelRunId)) return { replayOf: input.callId };
      if (view.calls[input.callId] !== undefined) {
        throw new Error(`Call ${input.callId} was reused with different input`);
      }
      if (view.modelRuns[modelRunId]?.status !== "running") {
        throw new Error(`Call ${input.callId} has no running ModelRun owner`);
      }
      return transition([
        callRequested({
          callId: input.callId,
          capability: {
            kind: input.kind ?? "tool",
            name: input.name,
            label: input.label,
            metadata: toJsonObject(input.toolMetadata),
          },
          catalogRevision: this.catalogRevision,
          executionOwner: input.executionOwner ?? "runtime",
          input: input.input,
          inputSchemaInput: input.inputSchemaInput,
          inputError: input.inputError,
          ordinal: input.ordinal,
          owner: { modelRunId },
          providerOptions: input.providerOptions,
        }),
      ]);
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
      const withPolicyReviewSettlement = (planned: Transition): Transition => {
        if (input.policyReviewChangeId === undefined) return planned;
        const context = view.contextChanges[input.policyReviewChangeId];
        if (context === undefined) {
          throw new Error(`Policy review ContextChange ${input.policyReviewChangeId} does not exist`);
        }
        if (context.kind !== "policy-review") {
          throw new Error(`ContextChange ${input.policyReviewChangeId} is not a policy review`);
        }
        if (context.status === "settled") return planned;
        return transition([
          ...commitTransitions([planned]),
          fact("context.settled", {
            changeId: input.policyReviewChangeId,
            kind: "policy-review",
            outcome: "completed",
          }),
        ]);
      };
      const existing = view.attempts[attemptId];
      if (existing?.callId === input.callId) {
        return { replayOf: attemptId };
      }
      if (existing !== undefined) throw new Error(`Attempt ${attemptId} is already terminal`);
      const plan = this.executionPlan(
        view,
        input,
        input.decision.type === "approval"
          ? (view.interactions[input.decision.interactionId]?.approvalPlan?.sandboxProfile ?? this.sandboxProfile)
          : this.sandboxProfile,
      );
      if (input.decision.type === "approval") {
        const exact = view.interactions[input.decision.interactionId];
        if (exact?.status === "open") return { replayOf: exact.interactionId };
        if (exact?.outcome === "accepted") {
          if (
            !exact.approvalPlan ||
            input.policy !== this.policyRevision ||
            exact.approvalPlan.hostCapabilityDigest !== this.hostCapabilityDigest() ||
            exact.approvalPlan.executionContractRevision !== CODEX_EXECUTION_CONTRACT_REVISION ||
            exact.approvalPlan.operationId !== input.operationId
          )
            throw new Error("Approved execution no longer matches the active security contract");
          // Another physical owner may accept the Interaction after the
          // pre-read above. Do not publish Attempt facts under the stable
          // approval-opening commit identity; the next plan pass resumes it
          // under the Attempt-owned identity.
          if (!approvalAcceptedAtPlanStart) return { replayOf: exact.interactionId };
          return withPolicyReviewSettlement(
            resumeApprovedExecution(view, {
              attemptId,
              callId: input.callId,
              turnAttemptEpoch: this.turnAttemptEpoch,
            }),
          );
        }
        if (input.policy !== this.policyRevision) {
          throw new Error(
            `Call ${input.callId} policy revision ${input.policy} does not match current revision ${this.policyRevision}`,
          );
        }
        return withPolicyReviewSettlement(
          planExecution(view, {
            attemptId,
            decision: input.decision,
            plan,
            turnAttemptEpoch: this.turnAttemptEpoch,
          }),
        );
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
      return withPolicyReviewSettlement(
        planExecution(view, {
          attemptId,
          decision: input.decision,
          plan,
          turnAttemptEpoch: this.turnAttemptEpoch,
        }),
      );
    });
  }

  admitClientExecution(input: RuntimeCallExecutionInput & { readonly effectInput: unknown; readonly at?: string }) {
    const attemptId = input.attemptId ?? this.attemptId(input.callId);
    const effectId = input.effectId ?? this.effectId(input.callId);
    const interactionId = `interaction_${canonicalDigest({
      sessionId: this.session.sessionId,
      turnId: this.turnId,
      callId: input.callId,
      attemptId,
    })}`;
    return this.session.transition({ at: input.at ?? isoNow(), commitId: `${attemptId}:client-dispatched` }, (view) => {
      const existing = view.attempts[attemptId];
      if (
        existing?.status === "running" &&
        view.effects[effectId]?.status === "dispatched" &&
        view.interactions[interactionId]?.status === "open"
      ) {
        return { replayOf: interactionId };
      }
      if (existing !== undefined) throw new Error(`Client Attempt ${attemptId} is only partially admitted`);
      return clientExecutionTransition(view, {
        plan: this.executionPlan(view, input),
        attemptId,
        effectId,
        effectInput: input.effectInput,
        interactionId,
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
        const call = view.calls[input.callId]!;
        if (call.executionOwner !== "client") return current.transition;
        return transition([
          ...current.transition.events,
          fact("interaction.opened", {
            interactionId: `interaction_${canonicalDigest({ sessionId: this.session.sessionId, turnId: this.turnId, callId: call.callId, attemptId: input.attemptId ?? this.attemptId(input.callId) })}`,
            request: { kind: "client-result", prompt: `Complete ${call.capability.name} in the client.` },
            subject: { callId: call.callId },
            subjectRevision: view.attempts[input.attemptId ?? this.attemptId(input.callId)]!.ordinal,
          }),
        ]);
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

  /** Provider-owned results and pre-execution denials have no Runtime Attempt or Effect. */
  settleCallWithoutExecution(
    input: Omit<RuntimeCallExecutionSettlement, "outcome"> & {
      readonly outcome: "completed" | "failed" | "rejected";
      readonly at?: string;
      readonly reason?: string;
      readonly source: "provider" | "policy" | "journal-native";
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
        if (input.outcome === "completed" && call.executionOwner !== "provider" && input.source !== "journal-native") {
          throw new Error(`Runtime Call ${input.callId} cannot complete without execution`);
        }
        return transition([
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
