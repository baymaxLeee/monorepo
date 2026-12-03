import { toJsonValue } from "#harness/call-facts.js";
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
  /** Required when an approval is opened because it controls the approved attempt's terminal transition. */
  readonly sandboxDenial?: "retry-exact-file-with-approval" | "terminal";
  readonly action: unknown;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
}

declare const executionPermitBrand: unique symbol;
const issuedExecutionPermits = new WeakSet<object>();

function freezePlanValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  for (const item of Object.values(value as Record<string, unknown>)) freezePlanValue(item);
  return Object.freeze(value);
}

/** One in-memory invocation capability minted only from a running durable
 * Attempt. Host implementations must receive this permit before doing I/O. */
export interface ExecutionPermit {
  readonly attemptId: string;
  readonly callId: string;
  /** Exact frozen values whose digests were committed with the Attempt. They
   * are carried to the atomic executor so an accepted approval can execute
   * after Host settings change without recomputing authority. */
  readonly action: unknown;
  readonly authority: unknown;
  readonly actionDigest: string;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
  readonly [executionPermitBrand]: true;
}

export function executionPermit(view: SessionView, plan: ExecutionPlan, attemptId: string): ExecutionPermit {
  const attempt = view.attempts[attemptId];
  const expected = binding(view, plan);
  if (
    attempt?.status !== "running" ||
    attempt.callId !== plan.callId ||
    attempt.actionDigest !== expected.actionDigest ||
    attempt.authorityDigest !== expected.authorityDigest ||
    attempt.policyRevision !== plan.policyRevision ||
    attempt.sandboxProfile !== plan.sandboxProfile ||
    attempt.workspaceGeneration !== plan.workspaceGeneration
  ) {
    throw new Error(`attempt ${attemptId} does not authorize this execution plan`);
  }
  const permit = Object.freeze({
    attemptId,
    callId: plan.callId,
    action: freezePlanValue(structuredClone(plan.action)),
    authority: freezePlanValue(structuredClone(plan.authority)),
    actionDigest: expected.actionDigest,
    authorityDigest: expected.authorityDigest,
    policyRevision: plan.policyRevision,
    sandboxProfile: plan.sandboxProfile,
    workspaceGeneration: plan.workspaceGeneration,
  }) as ExecutionPermit;
  issuedExecutionPermits.add(permit);
  return permit;
}

export function requireExecutionPermit(permit: ExecutionPermit, plan: ExecutionPlan): void {
  const actionDigest = canonicalDigest(plan.action);
  const authorityDigest = canonicalDigest(plan.authority);
  if (
    !issuedExecutionPermits.has(permit) ||
    permit.actionDigest !== canonicalDigest(permit.action) ||
    permit.authorityDigest !== canonicalDigest(permit.authority) ||
    permit.callId !== plan.callId ||
    permit.actionDigest !== actionDigest ||
    permit.authorityDigest !== authorityDigest ||
    permit.policyRevision !== plan.policyRevision ||
    permit.sandboxProfile !== plan.sandboxProfile ||
    permit.workspaceGeneration !== plan.workspaceGeneration
  ) {
    throw new Error("execution permit does not match the frozen execution plan");
  }
}

export type ExecutionPolicyDecision =
  | { readonly type: "allow"; readonly policy: string }
  | { readonly type: "deny"; readonly policy: string; readonly reason: string }
  | {
      readonly type: "settle";
      readonly output: JsonObject;
      readonly modelOutput: ModelToolOutput;
    }
  | {
      readonly type: "permission-grant";
      readonly interactionId: string;
      readonly subjectRevision: number;
      readonly request: InteractionRequest;
      readonly scope: "turn" | "session";
      readonly expiresAt?: string;
    }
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
  const expected = binding(view, input.plan);
  switch (input.decision.type) {
    case "settle":
      return transition([
        fact("call.settled", {
          callId: call.callId,
          outcome: "completed",
          output: input.decision.output,
          modelOutput: input.decision.modelOutput,
        }),
      ]);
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
            scope: input.decision.scope,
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
