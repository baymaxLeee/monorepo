import { canonicalDigest } from "#protocol/canonical.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import type { PermissionGrantScope } from "#protocol/session-events/families/permission.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { fact, transition, type Transition } from "./commit.js";

export function grantPermission(
  view: SessionView,
  input: {
    readonly grantId: string;
    readonly sourceInteractionId: string;
    readonly scope: PermissionGrantScope;
    readonly authority: JsonValue;
    readonly policyRevision: string;
    readonly expiresAt?: string;
  },
): Transition {
  const interaction = view.interactions[input.sourceInteractionId];
  const authorityDigest = canonicalDigest(input.authority);
  const responseId =
    interaction?.cause !== undefined && "responseId" in interaction.cause ? interaction.cause.responseId : undefined;
  const response = responseId === undefined ? undefined : view.responses[responseId];
  if (
    interaction?.request.kind !== "permission-grant" ||
    interaction.status !== "settled" ||
    interaction.outcome !== "accepted" ||
    response?.status !== "settled" ||
    response.outcome !== "applied" ||
    interaction.permissionBinding?.scope !== input.scope ||
    interaction.permissionBinding.authorityDigest !== authorityDigest ||
    interaction.permissionBinding.policyRevision !== input.policyRevision
  ) {
    throw new Error("a Permission Grant requires its exact accepted permission-grant Interaction");
  }
  return transition([
    fact("permission.granted", {
      ...input,
      authorityDigest,
    }),
  ]);
}

export function revokePermission(view: SessionView, grantId: string, reason?: string): Transition {
  const grant = view.permissionGrants[grantId];
  if (grant === undefined || grant.status !== "active") {
    throw new Error(`permission grant ${grantId} is not active`);
  }
  return transition([fact("permission.revoked", { grantId, reason })]);
}
