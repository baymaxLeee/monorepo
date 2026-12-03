// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { z } from "zod";

import { conforming, envelopeOf, id, jsonValue, known } from "../common.js";
import type { Envelope, JsonValue } from "../envelope.js";

export type PermissionGrantScope = "turn" | "session";

export interface PermissionGrantedData {
  readonly grantId: string;
  readonly sourceInteractionId: string;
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
        sourceInteractionId: id,
      }),
    ),
  ),
  "permission.revoked": envelopeOf(
    "permission.revoked",
    conforming<PermissionRevokedData>()(z.object({ grantId: id, reason: z.string().optional() })),
  ),
};
