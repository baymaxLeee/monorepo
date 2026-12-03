import { z } from "zod";

import { conforming, envelopeOf, id, jsonValue, known } from "../common.js";
import type { Envelope, JsonValue } from "../envelope.js";

export type PermissionGrantScope = "turn" | "session";

/** Scope belongs to the approver's response. The default is the current Turn. */
export function approvedGrantScope(data: JsonValue | undefined): PermissionGrantScope | undefined {
  if (data === undefined) return "turn";
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  if (!("scope" in data) || data.scope === "turn") return "turn";
  return data.scope === "session" ? "session" : undefined;
}

export interface PermissionGrantedData {
  readonly grantId: string;
  readonly sourceCallId: string;
  readonly scope: PermissionGrantScope;
  readonly authority: JsonValue;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly expiresAt?: string;
}

export interface PermissionRevokedData {
  readonly grantId: string;
  readonly reason?: string;
}

export type PermissionGranted = Envelope<"permission.granted", PermissionGrantedData>;
export type PermissionRevoked = Envelope<"permission.revoked", PermissionRevokedData>;
export type PermissionFact = PermissionGranted | PermissionRevoked;

export const permissionSchemas = {
  "permission.granted": envelopeOf(
    "permission.granted",
    conforming<PermissionGrantedData>()(
      z.object({
        authority: jsonValue,
        authorityDigest: z.string().min(1),
        expiresAt: z.string().optional(),
        grantId: id,
        policyRevision: z.string().min(1),
        scope: known<PermissionGrantScope>(),
        sourceCallId: id,
      }),
    ),
  ),
  "permission.revoked": envelopeOf(
    "permission.revoked",
    conforming<PermissionRevokedData>()(z.object({ grantId: id, reason: z.string().optional() })),
  ),
};
