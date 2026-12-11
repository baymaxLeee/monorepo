import { clonePermissionProfile, type BuiltInPermissionProfileId, type PermissionProfile } from "./permissions.js";

/** The complete user-visible authorization model. Hosts persist and transport
 * this value directly; sandbox and review behavior are derived only here. */
export type AuthorizationMode = "ask-for-approval" | "risk-based-approval" | "full-access";

export type CommandApprovalPolicy = "on-request" | "never";

export type AuthorizationReviewKind =
  | "dangerous-command"
  | "exec-policy-rule"
  | "external-side-effect"
  | "file-authority"
  | "network-access"
  | "mcp-tool"
  | "permission-request"
  | "terminal-input";

/** Product presets mirror the upstream picker. Only the preset id is persisted. */
const presets = {
  "ask-for-approval": { approvalPolicy: "on-request", approvalsReviewer: "user", profileId: ":workspace" },
  "risk-based-approval": { approvalPolicy: "on-request", approvalsReviewer: "auto_review", profileId: ":workspace" },
  "full-access": { approvalPolicy: "never", approvalsReviewer: "user", profileId: ":danger-full-access" },
} as const satisfies Record<
  AuthorizationMode,
  {
    approvalPolicy: CommandApprovalPolicy;
    approvalsReviewer: "user" | "auto_review";
    profileId: BuiltInPermissionProfileId;
  }
>;

export function compileAuthorizationMode(mode: AuthorizationMode) {
  return presets[mode];
}

export function permissionProfileIdForAuthorizationMode(mode: AuthorizationMode): BuiltInPermissionProfileId {
  return compileAuthorizationMode(mode).profileId;
}

export function permissionProfileForAuthorizationMode(
  mode: AuthorizationMode,
  workspaceProfile: PermissionProfile,
): PermissionProfile {
  if (permissionProfileIdForAuthorizationMode(mode) === ":workspace") return clonePermissionProfile(workspaceProfile);
  return { type: "disabled" };
}
