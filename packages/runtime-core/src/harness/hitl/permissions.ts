import { canonicalDigest } from "#protocol/canonical.js";
import type { PermissionGrantedData } from "#protocol/session-events/families/permission.js";
import { callTurn } from "#protocol/session-projection/selectors.js";
import type { PermissionGrantRow, SessionView } from "#protocol/session-projection/tables.js";

import { fact, transition, type Transition } from "../session-machine/commit.js";

export function activePermissionGrants(
  view: SessionView,
  turnId: string,
  policyRevision: string,
  now = Date.now(),
): readonly PermissionGrantRow[] {
  return Object.values(view.permissionGrants).filter((grant) => {
    if (grant.status !== "active" || grant.policyRevision !== policyRevision) return false;
    if (grant.expiresAt !== undefined && !(Date.parse(grant.expiresAt) > now)) return false;
    if (grant.scope === "session") return true;
    const call = view.calls[grant.sourceCallId];
    return call !== undefined && callTurn(view, call) === turnId;
  });
}

export function revokePermission(view: SessionView, grantId: string, reason?: string): Transition {
  const grant = view.permissionGrants[grantId];
  if (grant === undefined || grant.status !== "active") {
    throw new Error(`permission grant ${grantId} is not active`);
  }
  return transition([fact("permission.revoked", { grantId, reason })]);
}

export function grantPermission(
  data: Omit<PermissionGrantedData, "grantId">,
  cause: { policy: string } | { responseId: string },
) {
  const output = { scope: data.scope, permissions: data.authority };
  return [
    fact("call.settled", {
      callId: data.sourceCallId,
      cause,
      outcome: "completed",
      output,
      modelOutput: { type: "json", value: output },
    }),
    fact("permission.granted", { ...data, grantId: `grant_${canonicalDigest(data.sourceCallId)}` }),
  ];
}
