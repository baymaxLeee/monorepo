import { canonicalDigest } from "#protocol/canonical.js";
import type { ClearedBy } from "#protocol/session-events/families/call.js";
import type { ApprovalBinding } from "#protocol/session-events/families/interaction.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

declare const clearanceBrand: unique symbol;

export interface Clearance extends ApprovalBinding {
  readonly clearedBy: ClearedBy;
  readonly [clearanceBrand]: true;
}

export function approvalBinding(input: {
  readonly callId: string;
  readonly inputDigest: string;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly action: unknown;
}): ApprovalBinding {
  return Object.freeze({
    callId: input.callId,
    inputDigest: input.inputDigest,
    authorityDigest: input.authorityDigest,
    policyRevision: input.policyRevision,
    actionDigest: canonicalDigest(input.action),
  });
}

export function policyClearance(binding: ApprovalBinding, policy: string): Clearance {
  return Object.freeze({ ...binding, clearedBy: { policy } }) as Clearance;
}

export function acceptedCallApproval(view: Readonly<SessionView>, callId: string) {
  const latest = Object.values(view.interactions)
    .filter(
      (row) =>
        row.request.kind === "approval" &&
        row.origin === undefined &&
        "callId" in row.subject &&
        row.subject.callId === callId,
    )
    .sort((left, right) => left.introducedAt - right.introducedAt)
    .at(-1);
  if (
    latest?.status !== "settled" ||
    latest.outcome !== "accepted" ||
    latest.approvalBinding === undefined ||
    latest.cause === undefined ||
    !("responseId" in latest.cause)
  ) {
    return undefined;
  }
  const response = view.responses[latest.cause.responseId];
  if (
    response?.status !== "settled" ||
    response.outcome !== "applied" ||
    response.subjectRevision !== latest.subjectRevision ||
    !latest.approvalPlan ||
    Object.values(view.attempts).some((attempt) => attempt.clearanceInteractionId === latest.interactionId)
  ) {
    return undefined;
  }
  return latest;
}

export function approvedClearance(view: SessionView, expected: ApprovalBinding): Clearance | undefined {
  const call = view.calls[expected.callId];
  if (call === undefined || call.inputDigest !== expected.inputDigest) return undefined;
  const latest = acceptedCallApproval(view, expected.callId);
  if (!latest?.approvalBinding) return undefined;
  for (const key of ["callId", "inputDigest", "authorityDigest", "policyRevision", "actionDigest"] as const) {
    if (latest.approvalBinding[key] !== expected[key]) return undefined;
  }
  return Object.freeze({
    ...expected,
    clearedBy: { interactionId: latest.interactionId },
  }) as Clearance;
}

export function requireClearance(clearance: Clearance, expected: ApprovalBinding): void {
  for (const key of ["callId", "inputDigest", "authorityDigest", "policyRevision", "actionDigest"] as const) {
    if (clearance[key] !== expected[key]) {
      throw new Error(`execution clearance does not match ${key}`);
    }
  }
}
