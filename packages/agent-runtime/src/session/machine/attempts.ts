import { assertEnvironment, type ExecutionEnvironment } from "../../context/environment.js";
import {
  executionBinding,
  type ExecutionPlan,
  type ExecutionPolicyDecision,
} from "../../execution/authorization/permit.js";
import { CODEX_EXECUTION_CONTRACT_REVISION } from "../../execution/contract.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { JsonObject, ValueReference } from "../../protocol/session-events/envelope.js";
import type { AttemptSettledData } from "../../protocol/session-events/families/attempt.js";
import type { ModelToolOutput } from "../../protocol/session-events/families/call.js";
import type { ApprovalExecutionPlan } from "../../protocol/session-events/families/interaction.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { toJsonValue } from "./call-facts.js";
import {
  acceptedCallApproval,
  approvedClearance,
  policyClearance,
  requireClearance,
  type Clearance,
} from "./clearance.js";
import { fact, transition, type Transition } from "./commit.js";
import { grantPermission } from "./permissions.js";

function nextAttempt(view: SessionView, callId: string): number {
  return Object.values(view.attempts).filter((attempt) => attempt.callId === callId).length + 1;
}

function frozenAttemptPlan(view: SessionView, plan: ExecutionPlan) {
  const call = view.calls[plan.callId];
  if (!call) throw new Error(`call ${plan.callId} does not exist`);
  return {
    version: "codex-execution-plan-v3" as const,
    sessionId: plan.sessionId,
    turnId: plan.turnId,
    modelRunId: plan.modelRunId,
    callId: call.callId,
    tool: { name: call.capability.name, catalogRevision: call.catalogRevision },
    inputDigest: call.inputDigest,
    action: toJsonValue(plan.action),
    actionDigest: canonicalDigest(plan.action),
    requestedAuthority: toJsonValue(plan.authority),
    authorityDigest: canonicalDigest(plan.authority),
    policyRevision: plan.policyRevision,
    sandboxProfile: plan.sandboxProfile,
    workspaceGeneration: plan.workspaceGeneration,
    hostCapabilityDigest: plan.hostCapabilityDigest,
    executionContractRevision: plan.executionContractRevision,
    effectClass: plan.effectClass,
    operationId: plan.operationId,
    authorizationMode: plan.authorizationMode,
    environment: toJsonValue(plan.environment),
  };
}

function approvalExecutionPlan(view: SessionView, plan: ExecutionPlan): ApprovalExecutionPlan {
  const frozen = frozenAttemptPlan(view, plan);
  const { requestedAuthority, ...rest } = frozen;
  return { ...rest, authority: requestedAuthority };
}

export function executionPlanFromApproval(plan: ApprovalExecutionPlan): ExecutionPlan {
  if (plan.executionContractRevision !== CODEX_EXECUTION_CONTRACT_REVISION) {
    throw new Error("approved execution contract changed before the Attempt started");
  }
  const environment = plan.environment as unknown as ExecutionEnvironment;
  assertEnvironment(environment);
  return {
    sessionId: plan.sessionId,
    turnId: plan.turnId,
    modelRunId: plan.modelRunId,
    callId: plan.callId,
    action: plan.action,
    authority: plan.authority,
    policyRevision: plan.policyRevision,
    sandboxProfile: plan.sandboxProfile,
    workspaceGeneration: plan.workspaceGeneration,
    operationId: plan.operationId,
    effectClass: plan.effectClass,
    hostCapabilityDigest: plan.hostCapabilityDigest,
    executionContractRevision: plan.executionContractRevision,
    authorizationMode: plan.authorizationMode,
    environment,
  };
}

function startExecutionFacts(
  view: SessionView,
  input: {
    readonly plan: ExecutionPlan;
    readonly attemptId: string;
    readonly turnAttemptEpoch: number;
    readonly clearance: Clearance;
  },
) {
  const call = view.calls[input.plan.callId];
  if (call === undefined || call.status === "settled") {
    throw new Error(`call ${input.plan.callId} cannot execute`);
  }
  requireClearance(input.clearance, executionBinding(view, input.plan));
  return [
    ...(call.status === "requested"
      ? [fact("call.started", { callId: call.callId, clearedBy: input.clearance.clearedBy })]
      : []),
    fact("attempt.prepared", {
      attemptId: input.attemptId,
      actionDigest: input.clearance.actionDigest,
      authorityDigest: input.clearance.authorityDigest,
      callId: call.callId,
      clearanceInteractionId:
        "interactionId" in input.clearance.clearedBy ? input.clearance.clearedBy.interactionId : undefined,
      ordinal: nextAttempt(view, call.callId),
      policyRevision: input.plan.policyRevision,
      sandboxProfile: input.plan.sandboxProfile,
      turnAttemptEpoch: input.turnAttemptEpoch,
      workspaceGeneration: input.plan.workspaceGeneration,
      plan: frozenAttemptPlan(view, input.plan),
    }),
    fact("attempt.started", { attemptId: input.attemptId }),
  ];
}

export function planExecution(
  view: SessionView,
  input: {
    readonly plan: ExecutionPlan;
    readonly decision: ExecutionPolicyDecision;
    readonly attemptId: string;
    readonly turnAttemptEpoch: number;
  },
): Transition {
  const call = view.calls[input.plan.callId];
  if (call === undefined || call.status === "settled") {
    throw new Error(`call ${input.plan.callId} cannot execute`);
  }
  const expected = executionBinding(view, input.plan);
  switch (input.decision.type) {
    case "permissions-covered": {
      if (call.capability.name !== "request_permissions") throw new Error("unexpected permission request");
      const output = { permissions: {}, scope: "turn" };
      return transition([
        fact("call.settled", {
          callId: call.callId,
          outcome: "completed",
          cause: { policy: input.plan.policyRevision },
          output,
          modelOutput: { type: "json", value: output },
        }),
      ]);
    }
    case "grant":
      if (call.capability.name !== "request_permissions") throw new Error("unexpected permission grant");
      return transition(
        grantPermission(
          {
            sourceCallId: call.callId,
            scope: "turn",
            authority: toJsonValue(input.plan.authority),
            authorityDigest: expected.authorityDigest,
            policyRevision: input.plan.policyRevision,
          },
          { policy: input.plan.policyRevision },
        ),
      );
    case "permission-grant":
      if (input.decision.request.kind !== "permission-grant") {
        throw new Error("permission grant decision requires a permission-grant Interaction");
      }
      return transition([
        fact("interaction.opened", {
          interactionId: input.decision.interactionId,
          permissionBinding: {
            authority: toJsonValue(input.plan.authority),
            authorityDigest: expected.authorityDigest,
            policyRevision: input.plan.policyRevision,
          },
          expiresAt: input.decision.expiresAt,
          request: input.decision.request,
          subject: { callId: call.callId },
          subjectRevision: input.decision.subjectRevision,
        }),
      ]);
    case "deny":
      return transition([
        fact("call.settled", {
          callId: call.callId,
          cause: { policy: input.decision.policy },
          error: { code: "TOOL_EXECUTION_DENIED", message: input.decision.reason },
          outcome: "rejected",
          modelOutput: { type: "execution-denied", reason: input.decision.reason },
        }),
      ]);
    case "approval":
      return transition([
        fact("interaction.opened", {
          interactionId: input.decision.interactionId,
          approvalBinding: expected,
          approvalPlan: approvalExecutionPlan(view, input.plan),
          expiresAt: input.decision.expiresAt,
          request: input.decision.request,
          subject: { callId: call.callId },
          subjectRevision: input.decision.subjectRevision,
        }),
      ]);
    case "allow":
      return transition(
        startExecutionFacts(view, {
          attemptId: input.attemptId,
          clearance: policyClearance(expected, input.decision.policy),
          plan: input.plan,
          turnAttemptEpoch: input.turnAttemptEpoch,
        }),
      );
  }
}

export function admitClientExecution(
  view: SessionView,
  input: {
    readonly plan: ExecutionPlan;
    readonly attemptId: string;
    readonly effectId: string;
    readonly effectInput: unknown;
    readonly interactionId: string;
    readonly turnAttemptEpoch: number;
  },
): Transition {
  const call = view.calls[input.plan.callId];
  if (call?.executionOwner !== "client" || call.capability.name === "ask_user") {
    throw new Error(`call ${input.plan.callId} is not a dispatchable client Call`);
  }
  const expected = executionBinding(view, input.plan);
  const ordinal = nextAttempt(view, call.callId);
  return transition([
    ...startExecutionFacts(view, {
      attemptId: input.attemptId,
      clearance: policyClearance(expected, input.plan.policyRevision),
      plan: input.plan,
      turnAttemptEpoch: input.turnAttemptEpoch,
    }),
    fact("effect.claimed", {
      attemptId: input.attemptId,
      callId: call.callId,
      effectClass: input.plan.effectClass,
      effectId: input.effectId,
      inputDigest: canonicalDigest(input.effectInput),
      operationId: input.plan.operationId,
    }),
    fact("effect.dispatched", {
      effectId: input.effectId,
      hostExecutionId: `client:${input.effectId}`,
      hostIncarnation: `client:${input.plan.turnId}`,
      hostCapabilityDigest: input.plan.hostCapabilityDigest,
    }),
    fact("interaction.opened", {
      interactionId: input.interactionId,
      request: { kind: "client-result", prompt: `Complete ${call.capability.name} in the client.` },
      subject: { callId: call.callId },
      subjectRevision: ordinal,
    }),
  ]);
}

export function resumeApprovedExecution(
  view: SessionView,
  input: {
    readonly callId: string;
    readonly attemptId: string;
    readonly turnAttemptEpoch: number;
  },
): Transition {
  const approved = acceptedCallApproval(view, input.callId)?.approvalPlan;
  if (!approved) throw new Error(`call ${input.callId} has no accepted frozen execution plan`);
  const plan = executionPlanFromApproval(approved);
  const expected = executionBinding(view, plan);
  const clearance = approvedClearance(view, expected);
  if (!clearance) throw new Error(`call ${input.callId} has no accepted clearance for this action`);
  return transition(startExecutionFacts(view, { ...input, plan, clearance }));
}

export function settleExecutionAttempt(
  view: SessionView,
  attemptId: string,
  outcome: Omit<AttemptSettledData, "attemptId"> & {
    readonly modelOutput?: ModelToolOutput;
    readonly modelOutputRef?: ValueReference;
    readonly resultProviderOptions?: JsonObject;
  },
): Transition {
  const attempt = view.attempts[attemptId];
  if (attempt === undefined || attempt.status !== "running") {
    throw new Error(`attempt ${attemptId} is not running`);
  }
  const { modelOutput, modelOutputRef, resultProviderOptions, ...attemptOutcome } = outcome;
  const settledAttempt = fact("attempt.settled", { attemptId, ...attemptOutcome });

  const callOutcome =
    outcome.outcome === "completed"
      ? "completed"
      : outcome.outcome === "interrupted"
        ? "interrupted"
        : outcome.outcome === "unknown"
          ? "abandoned"
          : "failed";
  return transition([
    settledAttempt,
    fact("call.settled", {
      callId: attempt.callId,
      error: outcome.error,
      outcome: callOutcome,
      output: outcome.output === undefined ? undefined : toJsonValue(outcome.output),
      outputRef: outcome.outputRef,
      modelOutput:
        modelOutput ??
        (modelOutputRef === undefined && callOutcome !== "completed"
          ? { type: "error-text", value: outcome.error?.message ?? callOutcome }
          : undefined),
      modelOutputRef,
      resultProviderOptions,
      reason: outcome.outcome === "unknown" ? "execution-outcome-unknown" : undefined,
      terminalAttemptId: attemptId,
    }),
  ]);
}
