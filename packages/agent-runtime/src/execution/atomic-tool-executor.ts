import type { InferToolSetContext } from "@ai-sdk/provider-utils";
import type { GenericToolApprovalFunction, ModelMessage, ToolSet } from "ai";

import { requireExecutionPermit, type ExecutionPermit } from "../harness/call-executor.js";
import type { ExecutionPolicyDecision } from "../harness/call-executor.js";
import { toJsonValue } from "../harness/call-facts.js";
import { canonicalApprovalRequest, canonicalPermissionGrantRequest } from "../harness/session-machine/responses.js";
import { canonicalDigest } from "../protocol/canonical.js";
import type { JsonObject } from "../protocol/session-events/envelope.js";
import type { PermissionGrantRow } from "../protocol/session-projection/tables.js";
import { toolPolicyFromMetadata } from "../tools/core/manifest.js";
import type { ApprovalReviewer } from "./approval-reviewer.js";
import {
  compileAuthorizationMode,
  permissionProfileForAuthorizationMode,
  type AuthorizationMode,
  type AuthorizationReviewDisposition,
  type AuthorizationReviewKind,
  type CompiledAuthorizationMode,
} from "./authorization-mode.js";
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
  validateAdditionalPermissions,
  type AdditionalPermissionProfile,
  type PermissionProfile,
} from "./permissions.js";
import type { ProcessIdentity } from "./process-manager.js";
import {
  permissionAuthoritySchema,
  permissionsFromRequest,
  requestPermissionsArgs,
  type RequestPermissionsInput,
} from "./request-permissions.js";
import { SessionServices } from "./session-services.js";
import { bashArgs, commandForPolicy } from "./shell-tools.js";

export interface BashExecutionInput {
  command: string;
  shell?: string;
  login?: boolean;
  tty?: boolean;
  workdir?: string;
  timeout_ms?: number;
}

export type SandboxViolation =
  | { type: "file-system"; operation: "read" | "write"; path: string }
  | { type: "network"; host: string; port: number; protocol: "http" | "https" };

export function permissionsForSandboxViolation(violation: SandboxViolation): AdditionalPermissionProfile {
  if (violation.type === "network") {
    throw new Error("network sandbox denial is terminal without endpoint-scoped host enforcement");
  }
  return {
    file_system: violation.operation === "read" ? { read: [violation.path] } : { write: [violation.path] },
  };
}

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
  | { type: "sandbox-violation"; violation: SandboxViolation };

export interface AtomicCommandResult {
  stdout: string;
  stderr: string;
  outputMetadata?: CommandOutputMetadata;
  termination: CommandTermination;
}

export interface AtomicCallPlan {
  readonly action: unknown;
  readonly authority: unknown;
  readonly decision: ExecutionPolicyDecision;
  readonly input: unknown;
  readonly sandboxDenial: "retry-exact-file-with-approval" | "terminal";
}

export interface AtomicSandboxRetry {
  readonly deniedAttemptId: string;
  readonly additionalPermissions: AdditionalPermissionProfile;
  readonly violation: SandboxViolation;
}

export interface AtomicCallPlanInput {
  readonly callId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly toolMetadata?: unknown;
  readonly messages: readonly ModelMessage[];
  readonly policyRevision: string;
  readonly retry?: AtomicSandboxRetry;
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

function freezeValue<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  for (const item of Object.values(value as Record<string, unknown>)) freezeValue(item);
  return Object.freeze(value);
}

function networkRequestError(
  additional: AdditionalPermissionProfile | undefined,
  supported: "enabled" | "unsupported",
) {
  return additional?.network && supported === "unsupported"
    ? "this execution host cannot grant network access"
    : undefined;
}

function resultFromAttempt(result: SandboxAttemptResult): AtomicCommandResult {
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
      return { ...output, termination: { type: "sandbox-violation", violation: result.violation } };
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

function normalizedReview(status: unknown): { readonly type: string; readonly reason?: string } {
  if (status === undefined || status === "not-applicable") return { type: "not-applicable" };
  if (typeof status === "string") return { type: status };
  if (status && typeof status === "object" && typeof (status as { type?: unknown }).type === "string") {
    const value = status as { type: string; reason?: unknown };
    return { type: value.type, ...(typeof value.reason === "string" ? { reason: value.reason } : {}) };
  }
  return { type: "denied", reason: "tool policy returned an invalid decision" };
}

function promptRequirement(
  authorization: CompiledAuthorizationMode,
  kind: AuthorizationReviewKind,
  reason: string,
  options: { humanOnly?: boolean } = {},
): ExecApprovalRequirement {
  const disposition: AuthorizationReviewDisposition = authorization.review(kind, options);
  if (disposition === "allow") return { type: "skip", bypassSandbox: false, reason: null };
  return disposition === "prompt-user" ? { type: "needs-human-approval", reason } : { type: "needs-approval", reason };
}

export class AtomicToolExecutor {
  readonly services: SessionServices;
  private authorization: CompiledAuthorizationMode;
  private permissionProfile: PermissionProfile;

  get commandSessions() {
    return this.services.commands;
  }
  get networkPermissionRequests() {
    return this.settings.networkPermissionRequests ?? "enabled";
  }
  private closed = false;
  private draining?: Promise<void>;

  constructor(
    private readonly settings: {
      authorizationMode: AuthorizationMode;
      workspacePermissionProfile: PermissionProfile;
      execPolicy?: ExecPolicy;
      sessionServices?: SessionServices;
      permissionGrants?: readonly PermissionGrantRow[];
      fileSystemPolicy?: FileSystemPolicy;
      networkPermissionRequests?: "enabled" | "unsupported";
      approvalReviewer?: ApprovalReviewer;
    },
  ) {
    this.authorization = compileAuthorizationMode(settings.authorizationMode);
    this.services = settings.sessionServices ?? new SessionServices();
    this.permissionProfile = this.compilePermissionProfile(settings.authorizationMode);
  }

  private compilePermissionProfile(authorizationMode: AuthorizationMode): PermissionProfile {
    let profile = permissionProfileForAuthorizationMode(authorizationMode, this.settings.workspacePermissionProfile);
    for (const grant of this.settings.permissionGrants ?? []) {
      if (grant.status !== "active" || grant.authorityDigest !== canonicalDigest(grant.authority)) {
        throw new Error(`durable permission grant ${grant.grantId} is invalid`);
      }
      const authority = permissionAuthoritySchema.parse(grant.authority);
      const networkError = networkRequestError(authority, this.networkPermissionRequests);
      if (networkError) throw new Error(`durable permission grant ${grant.grantId} is unavailable: ${networkError}`);
      validateAdditionalPermissions(profile, authority, {
        immutableWriteRoots: this.settings.fileSystemPolicy?.immutableWriteRoots,
      });
      profile = applyAdditionalPermissions(profile, authority);
    }
    return profile;
  }

  async activateAuthorizationMode(authorizationMode: AuthorizationMode) {
    if (this.closed) throw new Error("atomic tool executor is closed");
    await this.services.stopProcesses();
    this.settings.authorizationMode = authorizationMode;
    this.authorization = compileAuthorizationMode(authorizationMode);
    this.permissionProfile = this.compilePermissionProfile(authorizationMode);
  }

  private bashAuthority(input: BashExecutionInput, retry?: AtomicSandboxRetry) {
    const requirement = this.reviewBash("authority", input, retry);
    if (requirement.type === "forbidden") throw new Error(requirement.reason);
    let permissionProfile = clonePermissionProfile(this.permissionProfile);
    let sandboxed = permissionProfile.type !== "disabled";
    if (requirement.type === "skip" && requirement.bypassSandbox) sandboxed = false;
    if (retry !== undefined) {
      permissionProfile = applyAdditionalPermissions(permissionProfile, retry.additionalPermissions);
      sandboxed = permissionProfile.type !== "disabled";
    }
    return freezeValue({
      toolName: "bash" as const,
      sandboxed,
      permissionProfile,
    });
  }

  private fileAuthority(toolName: FileToolName, input: unknown) {
    const policy = this.settings.fileSystemPolicy;
    if (!policy) throw new Error("execution host does not expose model file tools");
    const requirement = this.reviewFileTool("authority", toolName, input);
    if (requirement.type === "forbidden") throw new Error(requirement.reason);
    const accesses = fileToolAccesses(toolName, input, policy);
    return freezeValue({
      toolName,
      accesses: stableValue(accesses),
      permissionProfile: permissionProfileForFileAccesses(this.permissionProfile, accesses),
    });
  }

  private executionAuthority(toolName: string, input: unknown, retry?: AtomicSandboxRetry): unknown {
    if (toolName === "bash") {
      const args = bashArgs.parse(input);
      return args.session_id === undefined
        ? this.bashAuthority(commandForPolicy(args), retry)
        : freezeValue({ toolName, retainedSessionId: args.session_id });
    }
    if (toolName === "read_file" || toolName === "apply_patch" || toolName === "write_file") {
      return this.fileAuthority(toolName, input);
    }
    return freezeValue({ toolName, input: stableValue(input) });
  }

  async planCall(input: AtomicCallPlanInput): Promise<AtomicCallPlan> {
    if (this.closed) throw new Error("atomic tool executor is closed");
    const toolInput = structuredClone(input.input ?? {});
    const parsedBash = input.toolName === "bash" ? bashArgs.parse(toolInput) : undefined;
    if (input.retry !== undefined && (parsedBash === undefined || parsedBash.session_id !== undefined)) {
      throw new Error("sandbox retry requires an original Bash command");
    }
    const action = freezeValue(
      parsedBash === undefined
        ? stableValue(toolInput)
        : {
            toolName: "bash",
            input: stableValue(parsedBash.session_id === undefined ? commandForPolicy(parsedBash) : parsedBash),
            ...(input.retry ? { sandboxRetry: stableValue(input.retry) } : {}),
          },
    );
    if (input.toolName === "request_permissions") {
      if (input.retry !== undefined) throw new Error("request_permissions cannot be a sandbox retry");
      const request = requestPermissionsArgs.parse(toolInput);
      const authority = permissionsFromRequest(request);
      const status = normalizedReview(
        await this.reviewApproval(
          { toolCallId: input.callId, toolName: input.toolName, input: toolInput },
          [...input.messages],
          "permission-request",
          this.reviewPermissionRequest(input.callId, request),
        ),
      );
      const output = toJsonValue({ scope: request.scope, permissions: authority }) as JsonObject;
      const decision: ExecutionPolicyDecision =
        status.type === "not-applicable" || status.type === "approved"
          ? { type: "settle", output, modelOutput: { type: "json", value: output } }
          : status.type === "user-approval"
            ? {
                type: "permission-grant",
                interactionId: `permission_${canonicalDigest({
                  callId: input.callId,
                  authority,
                  policyRevision: input.policyRevision,
                  scope: request.scope,
                })}`,
                subjectRevision: 1,
                request: canonicalPermissionGrantRequest(status.reason ?? request.justification),
                scope: request.scope,
              }
            : {
                type: "deny",
                policy: input.policyRevision,
                reason: status.reason ?? "permission request denied by policy",
              };
      return { action, authority, decision, input: toolInput, sandboxDenial: "terminal" };
    }

    const toolCall = {
      type: "tool-call" as const,
      toolCallId: input.callId,
      toolName: input.toolName,
      input: toolInput,
      toolMetadata: input.toolMetadata,
      dynamic: true,
    };
    const reviewed =
      input.retry === undefined
        ? await this.reviewTool({
            toolCall,
            messages: [...input.messages],
            tools: undefined,
            toolsContext: {},
            runtimeContext: {},
          } as never)
        : await this.reviewApproval(
            toolCall,
            [...input.messages],
            "sandbox-escalation",
            this.reviewBash(input.callId, commandForPolicy(parsedBash!), input.retry),
          );
    const status = normalizedReview(reviewed);
    const authority = this.executionAuthority(input.toolName, toolInput, input.retry);
    const decision: ExecutionPolicyDecision =
      status.type === "not-applicable" || status.type === "approved"
        ? { type: "allow", policy: input.policyRevision }
        : status.type === "user-approval"
          ? {
              type: "approval",
              interactionId: `approval_${canonicalDigest({
                action,
                authority,
                callId: input.callId,
                policyRevision: input.policyRevision,
              })}`,
              subjectRevision: 1,
              request: canonicalApprovalRequest(status.reason ?? `Allow ${input.toolName}?`),
            }
          : {
              type: "deny",
              policy: input.policyRevision,
              reason: status.reason ?? "tool execution denied by policy",
            };
    return {
      action,
      authority,
      decision,
      input: toolInput,
      sandboxDenial:
        parsedBash?.session_id === undefined && input.retry === undefined && this.authorization.mode !== "full-access"
          ? "retry-exact-file-with-approval"
          : "terminal",
    };
  }

  assertExecutionPermit(permit: ExecutionPermit, plan: Pick<AtomicCallPlan, "action" | "authority">): void {
    requireExecutionPermit(permit, {
      action: plan.action,
      authority: plan.authority,
      callId: permit.callId,
      policyRevision: permit.policyRevision,
      sandboxProfile: permit.sandboxProfile,
      workspaceGeneration: permit.workspaceGeneration,
    });
  }

  private permittedBashAuthority(permit: ExecutionPermit, input: BashExecutionInput) {
    const action = permit.action;
    const authority = permit.authority;
    this.assertExecutionPermit(permit, { action, authority });
    if (
      !action ||
      typeof action !== "object" ||
      (action as { toolName?: unknown }).toolName !== "bash" ||
      canonicalDigest((action as { input?: unknown }).input) !== canonicalDigest(commandForPolicy(input)) ||
      !authority ||
      typeof authority !== "object" ||
      (authority as { toolName?: unknown }).toolName !== "bash" ||
      typeof (authority as { sandboxed?: unknown }).sandboxed !== "boolean" ||
      !(authority as { permissionProfile?: unknown }).permissionProfile
    ) {
      throw new Error("frozen Bash authority is invalid");
    }
    return authority as ReturnType<AtomicToolExecutor["bashAuthority"]>;
  }

  requiresTerminalInputReview(permit: ExecutionPermit): boolean {
    this.assertExecutionPermit(permit, { action: permit.action, authority: permit.authority });
    return Boolean(
      permit.action && typeof permit.action === "object" && (permit.action as { sandboxRetry?: unknown }).sandboxRetry,
    );
  }

  private permittedFileAuthority(permit: ExecutionPermit, toolName: FileToolName, input: unknown) {
    const authority = permit.authority;
    this.assertExecutionPermit(permit, { action: input, authority });
    if (
      !authority ||
      typeof authority !== "object" ||
      (authority as { toolName?: unknown }).toolName !== toolName ||
      !Array.isArray((authority as { accesses?: unknown }).accesses) ||
      !(authority as { permissionProfile?: unknown }).permissionProfile
    ) {
      throw new Error(`frozen ${toolName} authority is invalid`);
    }
    return authority as ReturnType<AtomicToolExecutor["fileAuthority"]>;
  }

  private async reviewApproval(
    toolCall: { toolCallId: string; toolName: string; input: unknown },
    messages: ModelMessage[],
    category: AuthorizationReviewKind,
    requirement: ExecApprovalRequirement,
  ) {
    const status = approvalStatus(requirement);
    if (requirement.type !== "needs-approval" || this.authorization.mode !== "risk-based-approval") return status;
    const reviewer = this.settings.approvalReviewer;
    if (!reviewer) return status;

    const reviewed = await reviewer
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

  reviewBash(_toolCallId: string, input: BashExecutionInput, retry?: AtomicSandboxRetry): ExecApprovalRequirement {
    if (this.closed) throw new Error("atomic tool executor is closed");
    let requirement: ExecApprovalRequirement;
    let additionalPermissionsError: string | undefined;
    const additionalPermissions = retry?.additionalPermissions;
    try {
      if (
        retry !== undefined &&
        canonicalDigest(additionalPermissions) !== canonicalDigest(permissionsForSandboxViolation(retry.violation))
      ) {
        throw new Error("sandbox retry authority does not match its typed denial");
      }
      validateAdditionalPermissions(this.permissionProfile, additionalPermissions, {
        immutableWriteRoots: this.settings.fileSystemPolicy?.immutableWriteRoots,
      });
    } catch (error) {
      additionalPermissionsError = error instanceof Error ? error.message : "additional permissions are invalid";
    }
    const unsupportedNetwork = networkRequestError(additionalPermissions, this.networkPermissionRequests);
    if (additionalPermissionsError) {
      requirement = { type: "forbidden", reason: additionalPermissionsError };
    } else if (unsupportedNetwork) {
      requirement = { type: "forbidden", reason: unsupportedNetwork };
    } else {
      requirement = (this.settings.execPolicy ?? new ExecPolicy()).requirement({
        command: input.command,
        authorizationMode: this.settings.authorizationMode,
        permissionProfile: this.permissionProfile,
        sandboxPermissions: retry === undefined ? "use_default" : "with_additional_permissions",
        additionalPermissions,
      });
    }
    return requirement;
  }

  reviewPermissionRequest(_toolCallId: string, input: RequestPermissionsInput): ExecApprovalRequirement {
    if (this.closed) throw new Error("atomic tool executor is closed");
    let requirement: ExecApprovalRequirement;
    try {
      const networkError = networkRequestError(permissionsFromRequest(input), this.networkPermissionRequests);
      if (networkError) {
        requirement = { type: "forbidden", reason: networkError };
      } else if (this.permissionProfile.type === "external") {
        requirement = { type: "forbidden", reason: "external sandbox enforcement cannot grant turn permissions" };
      } else if (this.permissionProfile.type === "disabled") {
        requirement = { type: "skip", bypassSandbox: false, reason: null };
      } else {
        validateAdditionalPermissions(this.permissionProfile, permissionsFromRequest(input), {
          immutableWriteRoots: this.settings.fileSystemPolicy?.immutableWriteRoots,
        });
        const grantedProfile = applyAdditionalPermissions(this.permissionProfile, permissionsFromRequest(input));
        if (JSON.stringify(grantedProfile) === JSON.stringify(this.permissionProfile)) {
          requirement = { type: "skip", bypassSandbox: false, reason: null };
        } else {
          requirement = promptRequirement(
            this.authorization,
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
    return requirement;
  }

  reviewFileTool(_toolCallId: string, toolName: FileToolName, input: unknown): ExecApprovalRequirement {
    if (this.closed) throw new Error("atomic tool executor is closed");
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
      if (needsAuthority && this.permissionProfile.type === "external") {
        requirement = { type: "forbidden", reason: "external sandbox enforcement cannot grant host file access" };
      } else if (needsAuthority) {
        requirement = promptRequirement(
          this.authorization,
          "file-authority",
          "approval policy forbids additional file authority",
        );
        if (requirement.type !== "forbidden") {
          requirement = { ...requirement, reason: "file operation requires additional exact-path authority" };
        }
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
    return requirement;
  }

  readonly reviewTool: GenericToolApprovalFunction<ToolSet, InferToolSetContext<ToolSet>, Record<string, unknown>> =
    async ({ toolCall, messages }) => {
      if (toolCall.toolName === "bash") {
        try {
          const args = bashArgs.parse(toolCall.input);
          if (args.session_id !== undefined) {
            const elevated = this.commandSessions.requiresInputReview(args.session_id);
            if (!args.stdin || !elevated) {
              return "not-applicable";
            }
            return this.reviewApproval(
              toolCall,
              messages,
              "terminal-input",
              promptRequirement(this.authorization, "terminal-input", "terminal input requires approval"),
            );
          }
          const requirement = this.reviewBash(toolCall.toolCallId, commandForPolicy(args));
          const category = requirement.type === "needs-human-approval" ? "dangerous-command" : "exec-policy-rule";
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
        this.authorization.mode === "full-access" &&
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
            this.authorization,
            "external-side-effect",
            "approval policy forbids unclassified or external side effects",
          ),
        );
      }
      if (policy.execution === "client" || policy.capability === "interaction") return "not-applicable";
      if (policy.source === "mcp") {
        if (policy.effect === "read" && policy.trust !== "unknown") return "not-applicable";
        return this.reviewApproval(
          toolCall,
          messages,
          "mcp-tool",
          promptRequirement(this.authorization, "mcp-tool", "tool may cause an external side effect"),
        );
      }
      if (policy.effect === "unknown" || policy.effect === "destructive") {
        return this.reviewApproval(
          toolCall,
          messages,
          "external-side-effect",
          promptRequirement(
            this.authorization,
            "external-side-effect",
            "approval policy forbids unclassified or external side effects",
          ),
        );
      }
      if (policy.trust === "open-world" && !["none", "read"].includes(policy.effect)) {
        return this.reviewApproval(
          toolCall,
          messages,
          "external-side-effect",
          promptRequirement(this.authorization, "external-side-effect", "tool acts on an open-world target"),
        );
      }
      return "not-applicable";
    };

  async runBash(
    permit: ExecutionPermit,
    input: BashExecutionInput,
    execute: (attempt: SandboxAttempt) => Promise<SandboxAttemptResult>,
  ): Promise<AtomicCommandResult> {
    if (this.closed) throw new Error("atomic tool executor is closed");
    const authority = this.permittedBashAuthority(permit, input);
    const retrying = this.requiresTerminalInputReview(permit);
    return this.services.processes.run(async (process, abortSignal) => {
      const result = await execute({
        attempt: retrying ? 2 : 1,
        sandboxed: authority.sandboxed,
        permissionProfile: authority.permissionProfile,
        process,
        abortSignal,
      });
      return resultFromAttempt(result);
    });
  }

  async runFileTool<T>(
    permit: ExecutionPermit,
    toolName: FileToolName,
    input: unknown,
    execute: (authority: FileToolAuthority) => Promise<T>,
  ): Promise<T> {
    if (this.closed) throw new Error("atomic tool executor is closed");
    const authority = this.permittedFileAuthority(permit, toolName, input);
    return this.services.processes.run((process, abortSignal) =>
      execute({
        accesses: authority.accesses as FileAccess[],
        permissionProfile: authority.permissionProfile,
        process,
        abortSignal,
      }),
    );
  }

  close() {
    if (this.closed) return this.draining;
    this.closed = true;
    if (!this.settings.sessionServices) {
      this.draining = this.services.close();
    }
    return this.draining;
  }
}
