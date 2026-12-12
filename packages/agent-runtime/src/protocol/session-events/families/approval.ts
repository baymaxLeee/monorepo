import { z } from "zod";

import { canonicalDigest } from "../../canonical.js";
import { conforming, envelopeOf, id, jsonValue } from "../common.js";
import type { Envelope, JsonValue, JsonObject } from "../envelope.js";
import type { InteractionOpenedData } from "./interaction.js";

export const APPROVAL_ACCEPT_OPTION_ID = "accept";
export const APPROVAL_DECLINE_OPTION_ID = "decline";
export const APPROVAL_SESSION_OPTION_ID = "approve-for-session";
export const APPROVAL_RULE_OPTION_ID = "approve-execpolicy-amendment";

/** The submitted option and frozen request are the only decision inputs. */
export function responseOutcome(
  interaction: InteractionOpenedData,
  optionId: string | undefined,
): "accepted" | "declined" | undefined {
  if (
    interaction.request.kind !== "approval" &&
    interaction.request.kind !== "network-approval" &&
    interaction.request.kind !== "permission-grant"
  ) {
    return "accepted";
  }
  const available = new Set(interaction.request.options?.map((option) => option.id) ?? []);
  if (!available.has(APPROVAL_ACCEPT_OPTION_ID) || !available.has(APPROVAL_DECLINE_OPTION_ID)) {
    return undefined;
  }
  if (optionId === APPROVAL_ACCEPT_OPTION_ID) return "accepted";
  if (
    optionId === APPROVAL_RULE_OPTION_ID &&
    available.has(optionId) &&
    interaction.request.kind === "approval" &&
    interaction.request.proposedExecPolicyAmendment &&
    interaction.approvalPlan?.tool.name === "bash"
  )
    return "accepted";
  if (
    optionId === APPROVAL_SESSION_OPTION_ID &&
    available.has(optionId) &&
    (interaction.request.kind === "approval" || interaction.request.kind === "network-approval")
  )
    return "accepted";
  if (optionId === APPROVAL_DECLINE_OPTION_ID) return "declined";
  return undefined;
}

export type ApprovalCacheKey = JsonObject & {
  readonly kind: "exact-action";
  readonly actionDigest: string;
  readonly authorityDigest: string;
  readonly toolName: string;
};

export function approvalCacheKey(input: {
  readonly actionDigest: string;
  readonly authorityDigest: string;
  readonly toolName: string;
}): ApprovalCacheKey {
  return {
    kind: "exact-action",
    actionDigest: input.actionDigest,
    authorityDigest: input.authorityDigest,
    toolName: input.toolName,
  };
}

export function approvalCacheKeyDigest(input: Parameters<typeof approvalCacheKey>[0]): string {
  return canonicalDigest(approvalCacheKey(input));
}

/** Exact session approval cache identity. */
export interface ApprovalGrantedData {
  readonly grantId: string;
  readonly sourceInteractionId: string;
  readonly sourceResponseId: string;
  readonly cacheKey: JsonValue;
  readonly cacheKeyDigest: string;
  readonly policyRevision: string;
  readonly expiresAt?: string;
}

export interface ApprovalRevokedData {
  readonly grantId: string;
  readonly reason?: string;
}

export type ApprovalFact =
  | Envelope<"approval.granted", ApprovalGrantedData>
  | Envelope<"approval.revoked", ApprovalRevokedData>;

export const approvalSchemas = {
  "approval.granted": envelopeOf(
    "approval.granted",
    conforming<ApprovalGrantedData>()(
      z.strictObject({
        cacheKey: jsonValue,
        cacheKeyDigest: z.string().min(1),
        expiresAt: z.string().optional(),
        grantId: id,
        policyRevision: z.string().min(1),
        sourceInteractionId: id,
        sourceResponseId: id,
      }),
    ),
  ),
  "approval.revoked": envelopeOf(
    "approval.revoked",
    conforming<ApprovalRevokedData>()(z.strictObject({ grantId: id, reason: z.string().optional() })),
  ),
};
