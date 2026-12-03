import { executionBinding, type ExecutionPlan, type ExecutionPolicyDecision } from "../../execution/atomic/permit.js";
import type { JsonObject, ValueReference } from "../../protocol/session-events/envelope.js";
import type { AttemptSettledData } from "../../protocol/session-events/families/attempt.js";
import type { ModelToolOutput } from "../../protocol/session-events/families/call.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { toJsonValue } from "./call-facts.js";
import { approvedClearance, policyClearance, requireClearance, type Clearance } from "./clearance.js";
import { fact, transition, type Transition } from "./commit.js";
import { grantPermission } from "./permissions.js";

function nextAttempt(view: SessionView, callId: string): number {
  return Object.values(view.attempts).filter((attempt) => attempt.callId === callId).length + 1;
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
      if (input.plan.sandboxDenial === undefined) {
        throw new Error("approval execution plan must freeze its sandbox denial disposition");
      }
      return transition([
        fact("interaction.opened", {
          interactionId: input.decision.interactionId,
          approvalBinding: expected,
          approvalPlan: {
            action: toJsonValue(input.plan.action),
            authority: toJsonValue(input.plan.authority),
            policyRevision: input.plan.policyRevision,
            sandboxDenial: input.plan.sandboxDenial,
            sandboxProfile: input.plan.sandboxProfile,
            workspaceGeneration: input.plan.workspaceGeneration,
          },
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

export function resumeApprovedExecution(
  view: SessionView,
  input: {
    readonly plan: ExecutionPlan;
    readonly attemptId: string;
    readonly turnAttemptEpoch: number;
  },
): Transition {
  const expected = executionBinding(view, input.plan);
  const clearance = approvedClearance(view, expected);
  const approved =
    clearance && "interactionId" in clearance.clearedBy
      ? view.interactions[clearance.clearedBy.interactionId]?.approvalPlan
      : undefined;
  if (
    !clearance ||
    !approved ||
    approved.workspaceGeneration !== input.plan.workspaceGeneration ||
    approved.sandboxProfile !== input.plan.sandboxProfile ||
    approved.sandboxDenial !== input.plan.sandboxDenial
  ) {
    throw new Error(`call ${input.plan.callId} has no accepted clearance for this action`);
  }
  return transition(startExecutionFacts(view, { ...input, clearance }));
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
  if (outcome.outcome === "sandbox-denied") return transition([settledAttempt]);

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
