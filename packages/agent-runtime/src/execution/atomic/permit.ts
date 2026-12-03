import { canonicalDigest, frozenSnapshot } from "#protocol/canonical.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { approvalBinding } from "../../session/machine/clearance.js";
import { sandboxRetryForCall } from "./escalation.js";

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

export function executionPermit(
  view: SessionView,
  plan: ExecutionPlan,
  attemptId: string,
  effectId: string,
): ExecutionPermit {
  const attempt = view.attempts[attemptId];
  const expected = executionBinding(view, plan);
  const effect = view.effects[effectId];
  if (
    effect?.status !== "claimed" ||
    effect.attemptId !== attemptId ||
    effect.callId !== plan.callId ||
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
    action: frozenSnapshot(plan.action),
    authority: frozenSnapshot(plan.authority),
    actionDigest: expected.actionDigest,
    authorityDigest: expected.authorityDigest,
    policyRevision: plan.policyRevision,
    sandboxProfile: plan.sandboxProfile,
    workspaceGeneration: plan.workspaceGeneration,
  }) as ExecutionPermit;
  issuedExecutionPermits.add(permit);
  return permit;
}

export type ExecutionPolicyDecision =
  | { readonly type: "allow"; readonly policy: string }
  | { readonly type: "deny"; readonly policy: string; readonly reason: string }
  | {
      readonly type: "grant";
      readonly scope: "turn" | "session";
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

export function executionBinding(view: SessionView, plan: ExecutionPlan) {
  const call = view.calls[plan.callId];
  if (call === undefined || call.status === "settled") {
    throw new Error(`call ${plan.callId} cannot execute`);
  }
  if (call.capability.name === "bash") {
    const retry = sandboxRetryForCall(view, call.callId);
    const submitted =
      plan.action && typeof plan.action === "object" && "sandboxRetry" in plan.action
        ? plan.action.sandboxRetry
        : undefined;
    if (submitted !== undefined || retry !== undefined) {
      const denied = retry && view.attempts[retry.deniedAttemptId];
      if (
        !denied ||
        !retry ||
        submitted === undefined ||
        canonicalDigest(submitted) !== canonicalDigest(retry) ||
        denied.workspaceGeneration !== plan.workspaceGeneration ||
        denied.sandboxProfile !== plan.sandboxProfile ||
        denied.policyRevision !== plan.policyRevision ||
        plan.sandboxDenial !== "terminal"
      ) {
        throw new Error("sandbox retry does not match the denied Attempt in this workspace");
      }
    }
  }
  return approvalBinding({
    action: plan.action,
    authorityDigest: canonicalDigest(plan.authority),
    callId: call.callId,
    inputDigest: call.inputDigest,
    policyRevision: plan.policyRevision,
  });
}

/** Bind the invocation to its actual caller before the host receives the permit. */
export function assertPermittedAction(
  permit: ExecutionPermit,
  callId: string,
  plan: Pick<ExecutionPlan, "action" | "authority">,
) {
  if (
    !issuedExecutionPermits.has(permit) ||
    permit.callId !== callId ||
    permit.actionDigest !== canonicalDigest(plan.action) ||
    permit.authorityDigest !== canonicalDigest(plan.authority)
  ) {
    throw new Error("execution permit does not match the frozen execution plan");
  }
}
