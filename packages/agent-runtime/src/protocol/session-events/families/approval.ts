import { z } from "zod";

import { conforming, envelopeOf, id, jsonValue } from "../common.js";
import type { Envelope, JsonValue } from "../envelope.js";

/** Exact Codex-derived session approval cache identity. */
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
      z.object({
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
    conforming<ApprovalRevokedData>()(z.object({ grantId: id, reason: z.string().optional() })),
  ),
};
