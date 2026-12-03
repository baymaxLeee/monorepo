import { canonicalDigest } from "#protocol/canonical.js";
import { callTurn } from "#protocol/session-projection/selectors.js";
import type { PermissionGrantRow, SessionView } from "#protocol/session-projection/tables.js";

import { fact, transition, type Transition } from "./commit.js";

export function activePermissionGrants(
  view: SessionView,
  turnId: string,
  at: string = new Date().toISOString(),
): readonly PermissionGrantRow[] {
  return Object.values(view.permissionGrants).filter((grant) => {
    if (grant.status !== "active" || (grant.expiresAt !== undefined && grant.expiresAt <= at)) return false;
    if (grant.scope === "session") return true;
    const interaction = view.interactions[grant.sourceInteractionId];
    if (interaction === undefined || !("callId" in interaction.subject)) return false;
    const call = view.calls[interaction.subject.callId];
    return call !== undefined && callTurn(view, call) === turnId;
  });
}

export function grantPermission(
  view: SessionView,
  input: {
    readonly grantId: string;
    readonly sourceInteractionId: string;
  },
): Transition {
  const interaction = view.interactions[input.sourceInteractionId];
  const binding = interaction?.permissionBinding;
  const responseId =
    interaction?.cause !== undefined && "responseId" in interaction.cause ? interaction.cause.responseId : undefined;
  const response = responseId === undefined ? undefined : view.responses[responseId];
  if (
    interaction?.request.kind !== "permission-grant" ||
    interaction.status !== "settled" ||
    interaction.outcome !== "accepted" ||
    response?.status !== "settled" ||
    response.outcome !== "applied" ||
    binding === undefined ||
    binding.authorityDigest !== canonicalDigest(binding.authority)
  ) {
    throw new Error("a Permission Grant requires its exact accepted permission-grant Interaction");
  }
  return transition([
    fact("permission.granted", {
      authority: binding.authority,
      authorityDigest: binding.authorityDigest,
      expiresAt: interaction.expiresAt,
      grantId: input.grantId,
      policyRevision: binding.policyRevision,
      scope: binding.scope,
      sourceInteractionId: input.sourceInteractionId,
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
