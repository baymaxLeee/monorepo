import { createHash, randomUUID } from "node:crypto";

import type { InferToolSetContext } from "@ai-sdk/provider-utils";
import type { GenericToolApprovalFunction, ModelMessage, ToolSet, UIMessage } from "ai";

import { toolPolicyFromMetadata } from "../tools/core/manifest.js";
import {
  compileApprovalPolicy,
  type ApprovalPolicySource,
  type ApprovalPromptDisposition,
  type ApprovalPromptKind,
  type CompiledApprovalPolicy,
} from "./approval-policy.js";
import type { ApprovalReviewDecision, ApprovalReviewer } from "./approval-reviewer.js";
import { type ExecApprovalRequirement, ExecPolicy } from "./exec-policy.js";
import {
  fileToolAccesses,
  FilePolicyError,
  permissionProfileFileAccess,
  permissionProfileForFileAccesses,
  type FileAccess,
  type FileSystemPolicy,
  type FileToolAuthority,
  type FileToolName,
} from "./file-access.js";
import {
  applyAdditionalPermissions,
  clonePermissionProfile,
  permissionProfileForEscalatedCommand,
  permissionProfileHasDeniedReads,
  validateAdditionalPermissions,
  type AdditionalPermissionProfile,
  type PermissionProfile,
  type SandboxPermissions,
} from "./permissions.js";
import type { ProcessIdentity } from "./process-manager.js";
import { permissionsFromRequest, requestPermissionsArgs, type RequestPermissionsInput } from "./request-permissions.js";
import { pendingBashRetries } from "./retries.js";
import { SessionServices } from "./session-services.js";
import { bashArgs, commandForPolicy } from "./shell-tools.js";

export interface BashExecutionInput {
  command: string;
  shell?: string;
  login?: boolean;
  tty?: boolean;
  workdir?: string;
  timeout_ms?: number;
  sandbox_permissions: SandboxPermissions;
  additional_permissions?: AdditionalPermissionProfile;
  retry_of?: string;
  justification?: string;
}

export type SandboxViolation =
  | { type: "file-system"; operation: "read" | "write"; path: string }
  | { type: "network"; host: string; port: number; protocol: "http" | "https" };

export interface CommandOutputStreamMetadata {
  totalBytes: number;
  truncated: boolean;
}

export interface CommandOutputMetadata {
  stdout: CommandOutputStreamMetadata;
  stderr: CommandOutputStreamMetadata;
}

interface SandboxAttemptOutput {
  stdout: string;
  stderr: string;
  outputMetadata?: CommandOutputMetadata;
}

export type SandboxAttemptResult = SandboxAttemptOutput &
  (
    | { type: "exit"; exitCode: number }
    | { type: "timeout"; timeoutMs: number }
    | { type: "start-error"; message: string }
    | { type: "sandbox-unavailable"; message: string }
    | { type: "sandbox-violation"; violation: SandboxViolation }
  );

export interface SandboxAttempt {
  attempt: 1 | 2;
  sandboxed: boolean;
  permissionProfile: PermissionProfile;
  process: ProcessIdentity;
  abortSignal: AbortSignal;
}

export type CommandTermination =
  | { type: "exit"; exitCode: number }
  | { type: "timeout"; timeoutMs: number }
  | { type: "start-error"; message: string }
  | { type: "sandbox-unavailable"; message: string }
  | { type: "sandbox-violation"; violation: SandboxViolation; retryId?: string };

export interface OrchestratedCommandResult {
  stdout: string;
  stderr: string;
  outputMetadata?: CommandOutputMetadata;
  termination: CommandTermination;
}

interface Admission {
  kind: "bash" | "file" | "permissions";
  identity: string;
  requirement: ExecApprovalRequirement;
  retryId?: string;
  accesses?: FileAccess[];
  grantedProfile?: PermissionProfile;
}

interface CachedReview {
  identity: string;
  decision: Promise<ApprovalReviewDecision | { outcome: "error"; reason: string }>;
}

interface RetryRecord {
  approvedCall?: { id: string; identity: string };
  identity: string;
  violation: SandboxViolation;
  consumed: boolean;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableValue(item)]),
    );
  }
  return value;
}

function freezeValue(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  for (const item of Object.values(value)) freezeValue(item);
  return Object.freeze(value);
}

function executionIdentity(input: BashExecutionInput, includeAuthority: boolean): string {
  const value = includeAuthority
    ? input
    : {
        command: input.command,
        workdir: input.workdir ?? null,
        timeout_ms: input.timeout_ms,
        shell: input.shell,
        login: input.login,
        tty: input.tty,
      };
  return createHash("sha256")
    .update(JSON.stringify(stableValue(value)))
    .digest("hex");
}

function toolExecutionIdentity(toolName: string, input: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(stableValue({ toolName, input })))
    .digest("hex");
}

function networkRequestError(
  additional: AdditionalPermissionProfile | undefined,
  supported: "enabled" | "unsupported",
) {
  return additional?.network && supported === "unsupported"
    ? "this execution host cannot grant network access"
    : undefined;
}

function retryAuthorityExactlyMatches(
  additional: AdditionalPermissionProfile | undefined,
  violation: SandboxViolation,
  supported: "enabled" | "unsupported",
) {
  if (violation.type === "network") {
    return supported === "enabled" && additional?.network?.enabled === true && !additional.file_system;
  }
  if (!additional?.file_system || additional.network) return false;
  const grants =
    violation.operation === "read"
      ? [...(additional.file_system.read ?? []), ...(additional.file_system.write ?? [])]
      : (additional.file_system.write ?? []);
  return grants.length === 1 && grants[0].replace(/\/+$/u, "") === violation.path.replace(/\/+$/u, "");
}

function resultFromAttempt(result: SandboxAttemptResult, retryId?: string): OrchestratedCommandResult {
  const output = {
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.outputMetadata ? { outputMetadata: result.outputMetadata } : {}),
  };
  switch (result.type) {
    case "exit":
      return { ...output, termination: { type: "exit", exitCode: result.exitCode } };
    case "timeout":
      return { ...output, termination: { type: "timeout", timeoutMs: result.timeoutMs } };
    case "start-error":
      return { ...output, termination: { type: "start-error", message: result.message } };
    case "sandbox-unavailable":
      return { ...output, termination: { type: "sandbox-unavailable", message: result.message } };
    case "sandbox-violation":
      return {
        ...output,
        termination: { type: "sandbox-violation", violation: result.violation, ...(retryId ? { retryId } : {}) },
      };
  }
}

function approvalStatus(requirement: ExecApprovalRequirement) {
  switch (requirement.type) {
    case "skip":
      return "not-applicable" as const;
    case "needs-approval":
    case "needs-human-approval":
      return { type: "user-approval" as const, ...(requirement.reason ? { reason: requirement.reason } : {}) };
    case "forbidden":
      return { type: "denied" as const, reason: requirement.reason };
  }
}

function promptRequirement(
  policy: CompiledApprovalPolicy,
  kind: ApprovalPromptKind,
  reason: string,
  options: { humanOnly?: boolean } = {},
): ExecApprovalRequirement {
  const disposition: ApprovalPromptDisposition = policy.prompt(kind, options);
  if (disposition === "deny") return { type: "forbidden", reason };
  return disposition === "prompt-user" ? { type: "needs-human-approval", reason } : { type: "needs-approval", reason };
}

export class ToolOrchestrator {
  readonly services: SessionServices;
  private approvalPolicy: CompiledApprovalPolicy;
  private permissionProfile: PermissionProfile;

  get commandSessions() {
    return this.services.commands;
  }
  get networkPermissionRequests() {
    return this.settings.networkPermissionRequests ?? "enabled";
  }
  private readonly admissions = new Map<string, Admission>();
  private readonly reviews = new Map<string, CachedReview>();
  private readonly retries = new Map<string, RetryRecord>();
  private readonly retryId: () => string;
  private closed = false;
  private draining?: Promise<void>;

  constructor(
    private readonly settings: {
      approvalPolicy: ApprovalPolicySource;
      permissionProfile: PermissionProfile;
      execPolicy?: ExecPolicy;
      retryId?: () => string;
      sessionServices?: SessionServices;
      continuation?: UIMessage;
      permissionHistory?: readonly UIMessage[];
      fileSystemPolicy?: FileSystemPolicy;
      networkPermissionRequests?: "enabled" | "unsupported";
      approvalReviewer?: ApprovalReviewer;
    },
  ) {
    this.approvalPolicy = compileApprovalPolicy(settings.approvalPolicy);
    this.retryId = settings.retryId ?? randomUUID;
    this.services = settings.sessionServices ?? new SessionServices();
    for (const message of settings.permissionHistory ?? []) {
      for (const part of message.parts) {
        if (
          part.type !== "tool-request_permissions" ||
          part.state !== "output-available" ||
          part.approval?.approved !== true
        )
          continue;
        const output = part.output as { status?: unknown; data?: { scope?: unknown; permissions?: unknown } };
        if (output.status !== "completed" || output.data?.scope !== "session") continue;
        const parsed = requestPermissionsArgs.safeParse(output.data.permissions);
        if (!parsed.success) throw new Error("persisted session permission grant is invalid");
        const permissions = permissionsFromRequest(parsed.data);
        const networkError = networkRequestError(permissions, this.networkPermissionRequests);
        if (networkError) throw new Error(`persisted session permission grant is unavailable: ${networkError}`);
        validateAdditionalPermissions(settings.permissionProfile, permissions, {
          immutableWriteRoots: settings.fileSystemPolicy?.immutableWriteRoots,
        });
        this.services.grantPermissions(permissions);
      }
    }
    this.permissionProfile = this.services.applyPermissionGrants(
      clonePermissionProfile(settings.permissionProfile),
      settings.fileSystemPolicy?.immutableWriteRoots,
    );
    if (settings.continuation) {
      for (const part of settings.continuation.parts) {
        if (part.type !== "tool-request_permissions" || part.state !== "output-available") continue;
        const output = part.output as {
          status?: unknown;
          data?: { scope?: unknown; permissions?: unknown };
        };
        const data = output.data;
        if (output.status !== "completed" || !data || !["turn", "session"].includes(String(data.scope))) continue;
        const parsed = requestPermissionsArgs.safeParse(data.permissions);
        if (!parsed.success) throw new Error("persisted permission grant is invalid");
        const networkError = networkRequestError(permissionsFromRequest(parsed.data), this.networkPermissionRequests);
        if (networkError) {
          throw new Error(`persisted permission grant is unavailable: ${networkError}`);
        }
        this.permissionProfile = applyAdditionalPermissions(
          this.permissionProfile,
          permissionsFromRequest(parsed.data),
        );
      }
      for (const retry of pendingBashRetries(settings.continuation)) {
        this.retries.set(retry.retryId, {
          identity: executionIdentity(retry.original, false),
          violation: retry.violation,
          consumed: false,
          approvedCall: { id: retry.toolCallId, identity: executionIdentity(retry.input, true) },
        });
      }
    }
  }

  async activateStepPolicy(approvalPolicy: ApprovalPolicySource, permissionProfile: PermissionProfile) {
    if (this.closed) throw new Error("tool orchestrator is closed");
    await this.services.stopProcesses();
    this.admissions.clear();
    this.reviews.clear();
    this.retries.clear();
    this.settings.approvalPolicy = approvalPolicy;
    this.settings.permissionProfile = permissionProfile;
    this.approvalPolicy = compileApprovalPolicy(approvalPolicy);
    this.permissionProfile = this.services.applyPermissionGrants(
      clonePermissionProfile(permissionProfile),
      this.settings.fileSystemPolicy?.immutableWriteRoots,
    );
  }

  private async reviewApproval(
    toolCall: { toolCallId: string; toolName: string; input: unknown },
    messages: ModelMessage[],
    category: ApprovalPromptKind,
    requirement: ExecApprovalRequirement,
  ) {
    const status = approvalStatus(requirement);
    if (requirement.type !== "needs-approval" || this.approvalPolicy.mode !== "granular") return status;
    const reviewer = this.settings.approvalReviewer;
    if (!reviewer) return status;

    const identity = toolExecutionIdentity(toolCall.toolName, toolCall.input);
    const existing = this.reviews.get(toolCall.toolCallId);
    if (existing && existing.identity !== identity) {
      return { type: "denied" as const, reason: `tool call ${toolCall.toolCallId} changed after review` };
    }
    const decision =
      existing?.decision ??
      reviewer
        .review({
          toolCallId: toolCall.toolCallId,
          category,
          reason: requirement.reason ?? "operation requires approval",
          action: Object.freeze({ toolName: toolCall.toolName, input: freezeValue(stableValue(toolCall.input)) }),
          messages,
        })
        .catch(() => ({
          outcome: "error" as const,
          reason: "reviewer unavailable",
        }));
    if (!existing) this.reviews.set(toolCall.toolCallId, { identity, decision });

    const reviewed = await decision;
    switch (reviewed.outcome) {
      case "approve":
        return { type: "approved" as const, reason: reviewed.reason };
      case "deny":
        return { type: "denied" as const, reason: reviewed.reason };
      case "escalate":
        return { type: "user-approval" as const, reason: reviewed.reason };
      case "error":
        return { type: "denied" as const, reason: `automatic risk review failed: ${reviewed.reason}` };
    }
  }

  reviewBash(toolCallId: string, input: BashExecutionInput): ExecApprovalRequirement {
    if (this.closed) throw new Error("tool orchestrator is closed");
    const identity = executionIdentity(input, true);
    const existing = this.admissions.get(toolCallId);
    if (existing) {
      if (existing.kind !== "bash" || existing.identity !== identity) {
        throw new Error(`tool call ${toolCallId} changed after admission`);
      }
      return existing.requirement;
    }

    let requirement: ExecApprovalRequirement;
    let additionalPermissionsError: string | undefined;
    try {
      validateAdditionalPermissions(this.permissionProfile, input.additional_permissions, {
        immutableWriteRoots: this.settings.fileSystemPolicy?.immutableWriteRoots,
      });
    } catch (error) {
      additionalPermissionsError = error instanceof Error ? error.message : "additional permissions are invalid";
    }
    const unsupportedNetwork = networkRequestError(input.additional_permissions, this.networkPermissionRequests);
    if (additionalPermissionsError) {
      requirement = { type: "forbidden", reason: additionalPermissionsError };
    } else if (unsupportedNetwork) {
      requirement = { type: "forbidden", reason: unsupportedNetwork };
    } else if (input.retry_of) {
      const retry = this.retries.get(input.retry_of);
      if (!retry) {
        requirement = { type: "forbidden", reason: "sandbox retry does not reference a current denial" };
      } else if (
        retry.approvedCall &&
        (retry.approvedCall.id !== toolCallId || retry.approvedCall.identity !== identity)
      ) {
        requirement = { type: "forbidden", reason: "sandbox retry differs from the approved continuation" };
      } else if (retry.identity !== executionIdentity(input, false)) {
        requirement = { type: "forbidden", reason: "sandbox retry changed the denied command or working directory" };
      } else if (input.sandbox_permissions === "use_default") {
        requirement = {
          type: "forbidden",
          reason: "sandbox retry must request the authority denied by the first attempt",
        };
      } else if (
        input.sandbox_permissions === "with_additional_permissions" &&
        !retryAuthorityExactlyMatches(input.additional_permissions, retry.violation, this.networkPermissionRequests)
      ) {
        requirement = {
          type: "forbidden",
          reason: "sandbox retry must request only the authority reported by the denial",
        };
      } else if (retry.violation.type === "network" && input.sandbox_permissions === "require_escalated") {
        requirement = {
          type: "forbidden",
          reason: "network denial retries must retain filesystem isolation",
        };
      } else {
        requirement = promptRequirement(
          this.approvalPolicy,
          "sandbox-escalation",
          "approval policy forbids sandbox denial retries",
        );
        if (requirement.type !== "forbidden") {
          requirement = { ...requirement, reason: "retry expands authority after a sandbox denial" };
        }
      }
    } else {
      requirement = (this.settings.execPolicy ?? new ExecPolicy()).requirement({
        command: input.command,
        approvalPolicy: this.settings.approvalPolicy,
        permissionProfile: this.permissionProfile,
        sandboxPermissions: input.sandbox_permissions,
        additionalPermissions: input.additional_permissions,
      });
    }
    this.admissions.set(toolCallId, {
      kind: "bash",
      identity,
      requirement,
      ...(input.retry_of ? { retryId: input.retry_of } : {}),
    });
    return requirement;
  }

  reviewPermissionRequest(toolCallId: string, input: RequestPermissionsInput): ExecApprovalRequirement {
    if (this.closed) throw new Error("tool orchestrator is closed");
    const identity = toolExecutionIdentity("request_permissions", input);
    const existing = this.admissions.get(toolCallId);
    if (existing) {
      if (existing.kind !== "permissions" || existing.identity !== identity) {
        throw new Error(`tool call ${toolCallId} changed after admission`);
      }
      return existing.requirement;
    }

    let requirement: ExecApprovalRequirement;
    let grantedProfile: PermissionProfile | undefined;
    try {
      const networkError = networkRequestError(permissionsFromRequest(input), this.networkPermissionRequests);
      if (networkError) {
        requirement = { type: "forbidden", reason: networkError };
      } else if (this.permissionProfile.type === "external") {
        requirement = { type: "forbidden", reason: "external sandbox enforcement cannot grant turn permissions" };
      } else if (this.permissionProfile.type === "disabled") {
        requirement = { type: "skip", bypassSandbox: false, reason: null };
        grantedProfile = clonePermissionProfile(this.permissionProfile);
      } else {
        validateAdditionalPermissions(this.permissionProfile, permissionsFromRequest(input), {
          immutableWriteRoots: this.settings.fileSystemPolicy?.immutableWriteRoots,
        });
        grantedProfile = applyAdditionalPermissions(this.permissionProfile, permissionsFromRequest(input));
        if (JSON.stringify(grantedProfile) === JSON.stringify(this.permissionProfile)) {
          requirement = { type: "skip", bypassSandbox: false, reason: null };
        } else {
          requirement = promptRequirement(
            this.approvalPolicy,
            "permission-request",
            "approval policy forbids permission requests",
          );
          if (requirement.type !== "forbidden") {
            requirement = { ...requirement, reason: input.justification };
          }
        }
      }
    } catch (error) {
      requirement = { type: "forbidden", reason: error instanceof Error ? error.message : "permission request failed" };
    }
    this.admissions.set(toolCallId, { kind: "permissions", identity, requirement, grantedProfile });
    return requirement;
  }

  grantPermissions(toolCallId: string, input: RequestPermissionsInput) {
    if (this.closed) throw new Error("tool orchestrator is closed");
    const identity = toolExecutionIdentity("request_permissions", input);
    const admission = this.admissions.get(toolCallId);
    if (!admission) throw new Error(`tool call ${toolCallId} was not admitted`);
    if (admission.kind !== "permissions" || admission.identity !== identity) {
      throw new Error(`tool call ${toolCallId} changed after admission`);
    }
    this.admissions.delete(toolCallId);
    if (admission.requirement.type === "forbidden") throw new Error(admission.requirement.reason);
    if (!admission.grantedProfile) throw new Error("permission request did not produce an enforceable grant");
    this.permissionProfile = clonePermissionProfile(admission.grantedProfile);
    if (
      input.scope === "session" &&
      (admission.requirement.type === "needs-approval" || admission.requirement.type === "needs-human-approval")
    ) {
      this.services.grantPermissions(permissionsFromRequest(input));
    }
    return { scope: input.scope, permissions: input };
  }

  reviewFileTool(toolCallId: string, toolName: FileToolName, input: unknown): ExecApprovalRequirement {
    if (this.closed) throw new Error("tool orchestrator is closed");
    const identity = toolExecutionIdentity(toolName, input);
    const existing = this.admissions.get(toolCallId);
    if (existing) {
      if (existing.kind !== "file" || existing.identity !== identity) {
        throw new Error(`tool call ${toolCallId} changed after admission`);
      }
      return existing.requirement;
    }
    const policy = this.settings.fileSystemPolicy;
    if (!policy) return { type: "forbidden", reason: "execution host does not expose model file tools" };

    let accesses: FileAccess[];
    let requirement: ExecApprovalRequirement;
    try {
      accesses = fileToolAccesses(toolName, input, policy);
      const decisions = accesses.map((access) => permissionProfileFileAccess(this.permissionProfile, access));
      if (decisions.includes("denied")) {
        throw new FilePolicyError("file access is denied by the active permission profile");
      }
      const needsAuthority = decisions.includes("missing");
      const mutates = accesses.some((access) => access.access === "write");
      if (needsAuthority && this.permissionProfile.type === "external") {
        requirement = { type: "forbidden", reason: "external sandbox enforcement cannot grant host file access" };
      } else if (needsAuthority) {
        requirement = promptRequirement(
          this.approvalPolicy,
          "file-authority",
          "approval policy forbids additional file authority",
        );
        if (requirement.type !== "forbidden") {
          requirement = { ...requirement, reason: "file operation requires additional exact-path authority" };
        }
      } else if (mutates && this.approvalPolicy.mode === "unless-trusted") {
        requirement = { type: "needs-human-approval", reason: "project is not trusted" };
      } else {
        requirement = { type: "skip", bypassSandbox: false, reason: null };
      }
    } catch (error) {
      accesses = [];
      requirement = {
        type: "forbidden",
        reason:
          error instanceof FilePolicyError
            ? error.reason
            : error instanceof Error
              ? error.message
              : "file admission failed",
      };
    }
    this.admissions.set(toolCallId, { kind: "file", identity, requirement, accesses });
    return requirement;
  }

  readonly toolApproval: GenericToolApprovalFunction<ToolSet, InferToolSetContext<ToolSet>, Record<string, unknown>> =
    async ({ toolCall, messages }) => {
      if (toolCall.toolName === "bash") {
        try {
          const args = bashArgs.parse(toolCall.input);
          if (args.session_id !== undefined) {
            const elevated = this.commandSessions.requiresInputReview(args.session_id);
            if (!args.stdin || (!elevated && this.approvalPolicy.mode !== "unless-trusted")) {
              return "not-applicable";
            }
            return this.reviewApproval(
              toolCall,
              messages,
              "terminal-input",
              promptRequirement(this.approvalPolicy, "terminal-input", "terminal input requires approval"),
            );
          }
          const requirement = this.reviewBash(toolCall.toolCallId, commandForPolicy(args));
          const category =
            args.sandbox_permissions === "use_default"
              ? requirement.type === "needs-human-approval"
                ? "dangerous-command"
                : "exec-policy-rule"
              : "sandbox-escalation";
          return this.reviewApproval(toolCall, messages, category, requirement);
        } catch (error) {
          return { type: "denied", reason: error instanceof Error ? error.message : "bash admission failed" };
        }
      }
      if (
        toolCall.toolName === "read_file" ||
        toolCall.toolName === "apply_patch" ||
        toolCall.toolName === "write_file"
      ) {
        try {
          return this.reviewApproval(
            toolCall,
            messages,
            "file-authority",
            this.reviewFileTool(toolCall.toolCallId, toolCall.toolName as FileToolName, toolCall.input),
          );
        } catch (error) {
          return { type: "denied", reason: error instanceof Error ? error.message : "file admission failed" };
        }
      }
      if (toolCall.toolName === "request_permissions") {
        try {
          return this.reviewApproval(
            toolCall,
            messages,
            "permission-request",
            this.reviewPermissionRequest(toolCall.toolCallId, requestPermissionsArgs.parse(toolCall.input)),
          );
        } catch (error) {
          return { type: "denied", reason: error instanceof Error ? error.message : "permission request failed" };
        }
      }
      const policy = toolPolicyFromMetadata(toolCall.toolMetadata);
      if (
        policy?.source === "mcp" &&
        this.approvalPolicy.mode === "never" &&
        this.permissionProfile.type === "disabled"
      ) {
        return "not-applicable";
      }
      if (!policy) {
        return this.reviewApproval(
          toolCall,
          messages,
          "external-side-effect",
          promptRequirement(
            this.approvalPolicy,
            "external-side-effect",
            "approval policy forbids unclassified or external side effects",
          ),
        );
      }
      if (policy.execution === "client" || policy.capability === "interaction") return "not-applicable";
      if (policy.source === "mcp") {
        if (this.approvalPolicy.mode === "never") {
          return { type: "denied", reason: "approval policy forbids MCP tool execution in a restricted sandbox" };
        }
        if (policy.effect === "read" && policy.trust !== "unknown") return "not-applicable";
        return this.reviewApproval(
          toolCall,
          messages,
          "mcp-tool",
          promptRequirement(this.approvalPolicy, "mcp-tool", "tool may cause an external side effect"),
        );
      }
      if (policy.effect === "unknown" || policy.effect === "destructive") {
        return this.reviewApproval(
          toolCall,
          messages,
          "external-side-effect",
          promptRequirement(
            this.approvalPolicy,
            "external-side-effect",
            "approval policy forbids unclassified or external side effects",
          ),
        );
      }
      if (this.approvalPolicy.mode === "unless-trusted" && !["none", "read"].includes(policy.effect)) {
        return this.reviewApproval(
          toolCall,
          messages,
          "external-side-effect",
          promptRequirement(this.approvalPolicy, "external-side-effect", "project is not trusted"),
        );
      }
      if (policy.trust === "open-world" && !["none", "read"].includes(policy.effect)) {
        return this.reviewApproval(
          toolCall,
          messages,
          "external-side-effect",
          promptRequirement(this.approvalPolicy, "external-side-effect", "tool acts on an open-world target"),
        );
      }
      return "not-applicable";
    };

  async runBash(
    toolCallId: string,
    input: BashExecutionInput,
    execute: (attempt: SandboxAttempt) => Promise<SandboxAttemptResult>,
  ): Promise<OrchestratedCommandResult> {
    if (this.closed) throw new Error("tool orchestrator is closed");
    const admission = this.admissions.get(toolCallId);
    if (!admission) throw new Error(`tool call ${toolCallId} was not admitted`);
    if (admission.kind !== "bash" || admission.identity !== executionIdentity(input, true)) {
      throw new Error(`tool call ${toolCallId} changed after admission`);
    }
    if (admission.requirement.type === "forbidden") throw new Error(admission.requirement.reason);

    const retry = admission.retryId ? this.retries.get(admission.retryId) : undefined;
    if (admission.retryId && (!retry || retry.consumed))
      throw new Error(`sandbox retry ${admission.retryId} was already consumed`);
    if (retry) retry.consumed = true;
    this.admissions.delete(toolCallId);

    let permissionProfile = clonePermissionProfile(this.permissionProfile);
    let sandboxed = permissionProfile.type !== "disabled";
    if (admission.requirement.type === "skip" && admission.requirement.bypassSandbox) sandboxed = false;
    if (input.sandbox_permissions === "with_additional_permissions") {
      permissionProfile = applyAdditionalPermissions(permissionProfile, input.additional_permissions);
      sandboxed = permissionProfile.type !== "disabled";
    } else if (input.sandbox_permissions === "require_escalated") {
      if (permissionProfileHasDeniedReads(permissionProfile)) {
        permissionProfile = permissionProfileForEscalatedCommand(permissionProfile);
        sandboxed = true;
      } else {
        permissionProfile = { type: "disabled" };
        sandboxed = false;
      }
    }

    return this.services.processes.run(async (process, abortSignal) => {
      const result = await execute({
        attempt: retry ? 2 : 1,
        sandboxed,
        permissionProfile,
        process,
        abortSignal,
      });
      if (result.type !== "sandbox-violation" || retry || this.approvalPolicy.mode === "never") {
        return resultFromAttempt(result);
      }
      const retryId = this.retryId();
      this.retries.set(retryId, {
        identity: executionIdentity(input, false),
        violation: result.violation,
        consumed: false,
      });
      return resultFromAttempt(result, retryId);
    });
  }

  async runFileTool<T>(
    toolCallId: string,
    toolName: FileToolName,
    input: unknown,
    execute: (authority: FileToolAuthority) => Promise<T>,
  ): Promise<T> {
    if (this.closed) throw new Error("tool orchestrator is closed");
    const admission = this.admissions.get(toolCallId);
    if (!admission) throw new Error(`tool call ${toolCallId} was not admitted`);
    if (admission.kind !== "file" || admission.identity !== toolExecutionIdentity(toolName, input)) {
      throw new Error(`tool call ${toolCallId} changed after admission`);
    }
    this.admissions.delete(toolCallId);
    if (admission.requirement.type === "forbidden") throw new Error(admission.requirement.reason);
    const accesses = admission.accesses ?? [];
    const permissionProfile = permissionProfileForFileAccesses(this.permissionProfile, accesses);
    return this.services.processes.run((process, abortSignal) =>
      execute({ accesses, permissionProfile, process, abortSignal }),
    );
  }

  close() {
    if (this.closed) return this.draining;
    this.closed = true;
    if (!this.settings.sessionServices) {
      this.draining = this.services.close();
    }
    this.admissions.clear();
    this.reviews.clear();
    this.retries.clear();
    return this.draining;
  }
}
