import { clonePermissionProfile, type BuiltInPermissionProfileId, type PermissionProfile } from "./permissions.js";

/** The complete user-visible authorization model. Hosts persist and transport
 * this value directly; sandbox and review behavior are derived only here. */
export type AuthorizationMode = "ask-for-approval" | "risk-based-approval" | "full-access";

export type AuthorizationReviewKind =
  | "dangerous-command"
  | "exec-policy-rule"
  | "external-side-effect"
  | "file-authority"
  | "mcp-tool"
  | "permission-request"
  | "sandbox-escalation"
  | "terminal-input";

export type AuthorizationReviewDisposition = "allow" | "review" | "prompt-user";

export class CompiledAuthorizationMode {
  constructor(readonly mode: AuthorizationMode) {}

  review(_kind: AuthorizationReviewKind, options: { humanOnly?: boolean } = {}): AuthorizationReviewDisposition {
    if (this.mode === "full-access") return "allow";
    if (this.mode === "ask-for-approval" || options.humanOnly) return "prompt-user";
    return "review";
  }
}

export function compileAuthorizationMode(mode: AuthorizationMode): CompiledAuthorizationMode {
  return new CompiledAuthorizationMode(mode);
}

export function permissionProfileIdForAuthorizationMode(mode: AuthorizationMode): BuiltInPermissionProfileId {
  return mode === "full-access" ? ":danger-full-access" : ":workspace";
}

export function permissionProfileForAuthorizationMode(
  mode: AuthorizationMode,
  workspaceProfile: PermissionProfile,
): PermissionProfile {
  if (mode !== "full-access") return clonePermissionProfile(workspaceProfile);
  if (workspaceProfile.type !== "managed") {
    throw new Error("full-access requires a host-managed sandbox profile");
  }
  return {
    type: "managed",
    fileSystem: { type: "unrestricted" },
    network: { type: "public" },
  };
}
