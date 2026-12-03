import { toJsonValue } from "#harness/call-facts.js";
// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { canonicalDigest } from "#protocol/canonical.js";
import type { JsonObject, ValueReference } from "#protocol/session-events/envelope.js";
import type { AttemptSettledData } from "#protocol/session-events/families/attempt.js";
import type { ModelToolOutput } from "#protocol/session-events/families/call.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { approvalBinding, approvedClearance, policyClearance, requireClearance, type Clearance } from "./clearance.js";
import { fact, transition, type Transition } from "./session-machine/commit.js";

export interface ExecutionPlan {
  readonly callId: string;
  readonly authority: unknown;
  readonly policyRevision: string;
  readonly action: unknown;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
}

export type ExecutionPolicyDecision =
  | { readonly type: "allow"; readonly policy: string }
  | { readonly type: "deny"; readonly policy: string; readonly reason: string }
  | {
      readonly type: "approval";
      readonly interactionId: string;
      readonly subjectRevision: number;
      readonly request: InteractionRequest;
      readonly expiresAt?: string;
    };

function binding(view: SessionView, plan: ExecutionPlan) {
  const call = view.calls[plan.callId];
  if (call === undefined || call.status === "settled") {
    throw new Error(`call ${plan.callId} cannot execute`);
  }
  return approvalBinding({
    action: plan.action,
    authorityDigest: canonicalDigest(plan.authority),
    callId: call.callId,
    inputDigest: call.inputDigest,
    policyRevision: plan.policyRevision,
  });
}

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
  requireClearance(input.clearance, binding(view, input.plan));
  return [
    ...(call.status === "requested"
      ? [fact("call.started", { callId: call.callId, clearedBy: input.clearance.clearedBy })]
      : []),
    fact("attempt.prepared", {
      attemptId: input.attemptId,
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
  const expected = binding(view, input.plan);
  switch (input.decision.type) {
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
          approvalPlan: {
            action: toJsonValue(input.plan.action),
            authority: toJsonValue(input.plan.authority),
            policyRevision: input.plan.policyRevision,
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
  const expected = binding(view, input.plan);
  const clearance = approvedClearance(view, expected);
  if (clearance === undefined) {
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
      modelOutput,
      modelOutputRef,
      resultProviderOptions,
      reason: outcome.outcome === "unknown" ? "execution-outcome-unknown" : undefined,
      terminalAttemptId: attemptId,
    }),
  ]);
}
