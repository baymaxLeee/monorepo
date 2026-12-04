import { canonicalDigest } from "../protocol/canonical.js";
import { callModelRun } from "../protocol/session-projection/selectors.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import type { ToolPolicySettings } from "./policy/tool-policy.js";

/**
 * Bump whenever the physical meaning of a Runtime-owned tool changes. Frozen
 * approvals and Attempts from another revision must never execute under the
 * new implementation.
 */
export const CODEX_EXECUTION_CONTRACT_REVISION = "codex-execution-contract-v2";

export function executionPolicyRevision(settings: ToolPolicySettings, mode: ToolPolicySettings["authorizationMode"]) {
  return canonicalDigest({
    contract: CODEX_EXECUTION_CONTRACT_REVISION,
    mode,
    profile: settings.workspacePermissionProfile,
    fileSystemPolicy: settings.fileSystemPolicy,
    execPolicy: settings.execPolicy?.revision,
  });
}

/** New calls inherit the issuing step. Resuming an approval checks the live authority. */
export function callPolicySettingsRevision(view: SessionView, callId?: string) {
  const call = callId && view.calls[callId];
  if (!call || Object.values(view.interactions).some((row) => row.approvalPlan?.callId === call.callId))
    return undefined;
  const issuer = callModelRun(view, call);
  return issuer ? view.modelRuns[issuer]?.settingsRevision : undefined;
}
