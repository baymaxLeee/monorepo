import { canonicalDigest } from "../../../protocol/canonical.js";
import type { PermissionGrantRow } from "../../../protocol/session-projection/tables.js";
import { toolPolicyFromMetadata } from "../../../tools/core/manifest.js";
import {
  permissionAuthoritySchema,
  permissionsFromRequest,
  type RequestPermissionsInput,
} from "../../../tools/execution/request-permissions.js";
import type { BashCommandArgs } from "../../../tools/execution/shell-tools.js";
import { permissionsForSandboxViolation, type SandboxRetryPlan } from "../escalation.js";
import {
  compileAuthorizationMode,
  permissionProfileForAuthorizationMode,
  type AuthorizationMode,
  type AuthorizationReviewKind,
} from "./authorization-mode.js";
import { ExecPolicy, type ExecApprovalRequirement } from "./exec-policy.js";
import {
  fileToolAccesses,
  FilePolicyError,
  permissionProfileFileAccess,
  permissionProfileForFileAccesses,
  type FileSystemPolicy,
  type FileToolName,
} from "./file-access.js";
import {
  applyAdditionalPermissions,
  validateAdditionalPermissions,
  type AdditionalPermissionProfile,
  type PermissionProfile,
} from "./permissions.js";

export interface ToolPolicySettings {
  authorizationMode: AuthorizationMode;
  workspacePermissionProfile: PermissionProfile;
  execPolicy?: ExecPolicy;
  fileSystemPolicy?: FileSystemPolicy;
  networkPermissionRequests?: "enabled" | "unsupported";
}

const allowed = { type: "skip", bypassSandbox: false, reason: null } as const;

/** One authority snapshot per authorization mode. Planning performs no host I/O. */
export class ToolPolicy {
  private readonly authorization;
  readonly baseline;
  readonly profile;
  private readonly rules;

  constructor(
    private readonly settings: ToolPolicySettings,
    readonly mode: AuthorizationMode,
    grants: readonly PermissionGrantRow[] = [],
  ) {
    this.authorization = compileAuthorizationMode(mode);
    this.rules = settings.execPolicy ?? new ExecPolicy();
    this.baseline = permissionProfileForAuthorizationMode(mode, settings.workspacePermissionProfile);
    let profile = this.baseline;
    for (const grant of grants) {
      if (grant.status !== "active" || grant.authorityDigest !== canonicalDigest(grant.authority))
        throw new Error(`durable permission grant ${grant.grantId} is invalid`);
      const additional = permissionAuthoritySchema.parse(grant.authority);
      this.validate(profile, additional);
      profile = applyAdditionalPermissions(profile, additional);
    }
    this.profile = profile;
  }

  private validate(profile: PermissionProfile, additional?: AdditionalPermissionProfile) {
    if (additional?.network && this.settings.networkPermissionRequests === "unsupported")
      throw new Error("this execution host cannot grant network access");
    validateAdditionalPermissions(profile, additional, {
      immutableWriteRoots: this.settings.fileSystemPolicy?.immutableWriteRoots,
    });
  }

  prompt(category: AuthorizationReviewKind, reason: string): ExecApprovalRequirement {
    const disposition = this.authorization.review(category);
    if (disposition === "allow") return allowed;
    return { type: disposition === "prompt-user" ? "needs-human-approval" : "needs-approval", reason };
  }

  bash(input: BashCommandArgs, retry?: SandboxRetryPlan) {
    const additional = retry?.additionalPermissions;
    if (retry && canonicalDigest(additional) !== canonicalDigest(permissionsForSandboxViolation(retry.violation)))
      throw new Error("sandbox retry authority does not match its typed denial");
    this.validate(this.profile, additional);
    const requirement = this.rules.requirement({
      command: input.command,
      authorizationMode: this.mode,
      permissionProfile: this.profile,
      additionalPermissions: additional,
    });
    if (requirement.type === "forbidden") throw new Error(requirement.reason);
    const profile = additional ? applyAdditionalPermissions(this.profile, additional) : this.profile;
    const bypass = !retry && requirement.type === "skip" && requirement.bypassSandbox;
    return {
      requirement,
      authority: {
        toolName: "bash" as const,
        permissionProfile: profile,
        sandboxed: profile.type !== "disabled" && !bypass,
      },
    };
  }

  file(toolName: FileToolName, input: unknown) {
    const policy = this.settings.fileSystemPolicy;
    if (!policy) throw new Error("execution host does not expose model file tools");
    const accesses = fileToolAccesses(toolName, input, policy);
    const decisions = accesses.map((access) => permissionProfileFileAccess(this.profile, access));
    if (decisions.includes("denied"))
      throw new FilePolicyError("file access is denied by the active permission profile");
    const missing = decisions.includes("missing");
    if (missing && this.profile.type === "external")
      throw new Error("external sandbox enforcement cannot grant host file access");
    return {
      authority: { toolName, accesses, permissionProfile: permissionProfileForFileAccesses(this.profile, accesses) },
      requirement: missing
        ? this.prompt("file-authority", "file operation requires additional exact-path authority")
        : allowed,
    };
  }

  permissionRequest(request: RequestPermissionsInput): ExecApprovalRequirement {
    const additional = permissionsFromRequest(request);
    if (additional.network && this.settings.networkPermissionRequests === "unsupported")
      return { type: "forbidden", reason: "this execution host cannot grant network access" };
    if (this.profile.type === "external")
      return { type: "forbidden", reason: "external sandbox enforcement cannot grant turn permissions" };
    if (this.profile.type === "disabled") return allowed;
    try {
      this.validate(this.profile, additional);
      if (canonicalDigest(applyAdditionalPermissions(this.profile, additional)) === canonicalDigest(this.profile))
        return allowed;
      return this.prompt("permission-request", request.justification);
    } catch (error) {
      return { type: "forbidden", reason: error instanceof Error ? error.message : "permission request failed" };
    }
  }

  manifest(metadata: unknown): { category: AuthorizationReviewKind; requirement: ExecApprovalRequirement } {
    const policy = toolPolicyFromMetadata(metadata);
    if (policy?.source === "mcp" && this.mode === "full-access" && this.profile.type === "disabled")
      return { category: "mcp-tool", requirement: allowed };
    if (policy?.execution === "client" || policy?.capability === "interaction")
      return { category: "external-side-effect", requirement: allowed };
    if (policy?.source === "mcp")
      return {
        category: "mcp-tool",
        requirement:
          policy.effect === "read" && policy.trust !== "unknown"
            ? allowed
            : this.prompt("mcp-tool", "tool may cause an external side effect"),
      };
    const category = "external-side-effect";
    if (!policy || policy.effect === "unknown" || policy.effect === "destructive")
      return {
        category,
        requirement: this.prompt(category, "approval policy forbids unclassified or external side effects"),
      };
    if (policy.trust === "open-world" && !["none", "read"].includes(policy.effect))
      return { category, requirement: this.prompt(category, "tool acts on an open-world target") };
    return { category, requirement: allowed };
  }
}
