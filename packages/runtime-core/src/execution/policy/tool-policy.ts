import { ExecPolicy, type ExecApprovalRequirement } from "../../exec-policy.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { PermissionGrantRow } from "../../protocol/session-projection/tables.js";
import { toolPolicyFromMetadata } from "../../tools/core/manifest.js";
import type { AgentToolPolicy } from "../../tools/core/types.js";
import { permissionAuthoritySchema, type RequestPermissionsInput } from "../../tools/execution/request-permissions.js";
import type { BashCommandArgs } from "../../tools/execution/shell-tools.js";
import { firstAttemptPermissionProfile } from "../../tools/sandboxing.js";
import {
  compileAuthorizationMode,
  permissionProfileForAuthorizationMode,
  type AuthorizationMode,
  type AuthorizationReviewKind,
} from "./authorization-mode.js";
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
    validateAdditionalPermissions(profile, additional, {
      immutableWriteRoots: this.settings.fileSystemPolicy?.immutableWriteRoots,
    });
  }

  prompt(reason: string): ExecApprovalRequirement {
    if (this.authorization.approvalPolicy === "never") return allowed;
    return { type: "needs-approval", reason };
  }

  bash(input: BashCommandArgs) {
    const requirement = this.rules.requirement({
      sandboxPermissions: input.sandbox_permissions,
      command: input.command,
      approvalPolicy: this.authorization.approvalPolicy,
      permissionProfile: this.profile,
    });
    if (requirement.type === "forbidden") throw new Error(requirement.reason);
    const profile = firstAttemptPermissionProfile(
      this.profile,
      requirement,
      input.sandbox_permissions,
      this.settings.fileSystemPolicy?.immutableWriteRoots,
    );
    return {
      requirement,
      proposedExecPolicyAmendment:
        requirement.type === "needs-approval"
          ? this.rules.proposedAmendment(input.command, input.prefix_rule, input.sandbox_permissions)
          : undefined,
      authority: {
        toolName: "bash" as const,
        permissionProfile: profile,
      },
    };
  }

  file(toolName: FileToolName, input: unknown) {
    const policy = this.settings.fileSystemPolicy;
    if (!policy) throw new Error("execution host does not expose model file tools");
    const accesses = fileToolAccesses(toolName, input, policy, this.profile);
    const decisions = accesses.map((access) => permissionProfileFileAccess(this.profile, access));
    if (decisions.includes("denied"))
      throw new FilePolicyError("file access is denied by the active permission profile");
    const missing = decisions.includes("missing");
    if (missing && this.profile.type === "external")
      throw new Error("external sandbox enforcement cannot grant host file access");
    return {
      authority: { toolName, accesses, permissionProfile: permissionProfileForFileAccesses(this.profile, accesses) },
      requirement: missing ? this.prompt("file operation requires additional exact-path authority") : allowed,
    };
  }

  permissionRequest(request: RequestPermissionsInput): ExecApprovalRequirement {
    const additional = request.permissions;
    if (this.profile.type === "external")
      return { type: "forbidden", reason: "external sandbox enforcement cannot grant turn permissions" };
    if (this.profile.type === "disabled") return allowed;
    try {
      this.validate(this.profile, additional);
      if (canonicalDigest(applyAdditionalPermissions(this.profile, additional)) === canonicalDigest(this.profile))
        return allowed;
      return this.prompt(request.reason ?? "Additional permissions requested");
    } catch (error) {
      return { type: "forbidden", reason: error instanceof Error ? error.message : "permission request failed" };
    }
  }

  manifest(metadata: unknown): {
    category: AuthorizationReviewKind;
    requirement: ExecApprovalRequirement;
    once?: boolean;
    pluginApprovalKey?: AgentToolPolicy["pluginApprovalKey"];
  } {
    const policy = toolPolicyFromMetadata(metadata);
    if (policy?.source === "mcp" || policy?.source === "extension") {
      if (!policy.pluginApprovalKey?.digest) throw new Error("Missing plugin tool registration");
      // The release manifest supplies the trusted equivalent of MCP annotations.
      const readOnly = policy.trust !== "unknown" && (policy.effect === "read" || policy.effect === "none");
      const closedWrite = policy.trust === "closed" && ["write", "add", "update"].includes(policy.effect);
      return {
        category: policy.source === "mcp" ? "mcp-tool" : "external-side-effect",
        pluginApprovalKey: policy.pluginApprovalKey,
        once: policy.pluginApprovalKey.session === false,
        requirement: readOnly || closedWrite ? allowed : this.prompt("tool may cause an external side effect"),
      };
    }
    if (policy?.execution === "client" && policy.effect !== "read" && policy.effect !== "none")
      return {
        category: "external-side-effect",
        requirement: this.prompt("允许助手执行这组页面操作吗？"),
        once: true,
      };
    if (policy?.execution === "client" || policy?.capability === "interaction")
      return { category: "external-side-effect", requirement: allowed };
    const category = "external-side-effect";
    if (!policy || policy.effect === "unknown" || policy.effect === "destructive")
      return {
        category,
        requirement: this.prompt("approval policy forbids unclassified or external side effects"),
      };
    if (policy.trust === "open-world" && !["none", "read"].includes(policy.effect))
      return { category, requirement: this.prompt("tool acts on an open-world target") };
    return { category, requirement: allowed };
  }
}
