import { canonicalDigest, frozenSnapshot } from "#protocol/canonical.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { assertEnvironment, type ExecutionEnvironment } from "../../context/environment.js";
import { approvalBinding } from "../../session/machine/clearance.js";
import { CODEX_EXECUTION_CONTRACT_REVISION } from "../contract.js";
import type { AuthorizationMode } from "../policy/authorization-mode.js";

export interface ExecutionPlan {
  readonly sessionId: string;
  readonly turnId: string;
  readonly modelRunId: string | null;
  readonly callId: string;
  readonly authority: unknown;
  readonly policyRevision: string;
  readonly action: unknown;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
  readonly operationId: string;
  readonly effectClass: "read" | "write" | "destructive" | "unknown";
  readonly hostCapabilityDigest: string;
  readonly executionContractRevision: string;
  readonly authorizationMode: AuthorizationMode;
  readonly environment: ExecutionEnvironment;
}

declare const executionPermitBrand: unique symbol;
const issuedExecutionPermits = new WeakSet<object>();

/** One in-memory invocation capability minted only from a running durable
 * Attempt. Host implementations must receive this permit before doing I/O. */
export interface ExecutionPermit {
  readonly sessionId: string;
  readonly turnId: string;
  readonly modelRunId: string | null;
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
  readonly operationId: string;
  readonly hostCapabilityDigest: string;
  readonly executionContractRevision: string;
  readonly authorizationMode: AuthorizationMode;
  readonly environment: ExecutionEnvironment;
  readonly [executionPermitBrand]: true;
}

export function executionPermit(view: SessionView, attemptId: string, effectId: string): ExecutionPermit {
  const attempt = view.attempts[attemptId];
  if (attempt?.status !== "running") throw new Error(`attempt ${attemptId} is not running`);
  const frozen = attempt.plan;
  const environment = frozen.environment as unknown as ExecutionEnvironment;
  assertEnvironment(environment);
  const plan: ExecutionPlan = {
    sessionId: frozen.sessionId,
    turnId: frozen.turnId,
    modelRunId: frozen.modelRunId,
    callId: frozen.callId,
    authority: frozen.requestedAuthority,
    policyRevision: frozen.policyRevision,
    action: frozen.action,
    sandboxProfile: frozen.sandboxProfile,
    workspaceGeneration: frozen.workspaceGeneration,
    operationId: frozen.operationId,
    effectClass: frozen.effectClass,
    hostCapabilityDigest: frozen.hostCapabilityDigest,
    executionContractRevision: frozen.executionContractRevision,
    authorizationMode: frozen.authorizationMode,
    environment,
  };
  const expected = executionBinding(view, plan);
  const effect = view.effects[effectId];
  if (
    (effect?.status !== "claimed" && effect?.status !== "dispatched") ||
    effect.attemptId !== attemptId ||
    effect.callId !== plan.callId ||
    attempt.callId !== plan.callId ||
    frozen.actionDigest !== expected.actionDigest ||
    frozen.authorityDigest !== expected.authorityDigest ||
    effect.operationId !== plan.operationId ||
    effect.effectClass !== plan.effectClass ||
    attempt.actionDigest !== expected.actionDigest ||
    attempt.authorityDigest !== expected.authorityDigest ||
    attempt.policyRevision !== plan.policyRevision ||
    attempt.sandboxProfile !== plan.sandboxProfile ||
    attempt.workspaceGeneration !== plan.workspaceGeneration ||
    plan.executionContractRevision !== CODEX_EXECUTION_CONTRACT_REVISION
  ) {
    throw new Error(`attempt ${attemptId} does not authorize this execution plan`);
  }
  const permit = Object.freeze({
    sessionId: plan.sessionId,
    turnId: plan.turnId,
    modelRunId: plan.modelRunId,
    attemptId,
    callId: plan.callId,
    action: frozenSnapshot(plan.action),
    authority: frozenSnapshot(plan.authority),
    actionDigest: expected.actionDigest,
    authorityDigest: expected.authorityDigest,
    policyRevision: plan.policyRevision,
    sandboxProfile: plan.sandboxProfile,
    workspaceGeneration: plan.workspaceGeneration,
    operationId: plan.operationId,
    hostCapabilityDigest: plan.hostCapabilityDigest,
    executionContractRevision: plan.executionContractRevision,
    authorizationMode: plan.authorizationMode,
    environment: frozenSnapshot(plan.environment),
  }) as ExecutionPermit;
  issuedExecutionPermits.add(permit);
  return permit;
}

export type ExecutionPolicyDecision =
  | { readonly type: "allow"; readonly policy: string }
  | { readonly type: "deny"; readonly policy: string; readonly reason: string }
  | { readonly type: "grant" }
  | { readonly type: "permissions-covered" }
  | {
      readonly type: "permission-grant";
      readonly interactionId: string;
      readonly subjectRevision: number;
      readonly request: InteractionRequest;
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
