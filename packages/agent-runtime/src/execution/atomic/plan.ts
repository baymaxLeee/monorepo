import type { ModelMessage } from "ai";

import { canonicalDigest, frozenSnapshot } from "../../protocol/canonical.js";
import { canonicalApprovalRequest, canonicalPermissionGrantRequest } from "../../session/machine/responses.js";
import { permissionsFromRequest, requestPermissionsArgs } from "../../tools/execution/request-permissions.js";
import { bashArgs, commandForPolicy } from "../../tools/execution/shell-tools.js";
import type { CommandSessions } from "../process/command-sessions.js";
import { terminalAuthority, stdinRequirement } from "../process/stdin-approval.js";
import type { ApprovalReviewer } from "./approval-reviewer.js";
import { reviewAction } from "./approval.js";
import type { SandboxRetryPlan } from "./escalation.js";
import type { ExecutionPolicyDecision } from "./permit.js";
import type { AuthorizationReviewKind } from "./policy/authorization-mode.js";
import type { ExecApprovalRequirement } from "./policy/exec-policy.js";
import type { ToolPolicy } from "./policy/tool-policy.js";

export interface AtomicCallPlan {
  readonly action: unknown;
  readonly authority: unknown;
  readonly decision: ExecutionPolicyDecision;
  readonly input: unknown;
  readonly sandboxDenial: "retry-exact-file-with-approval" | "terminal";
}

export interface AtomicCallPlanInput {
  readonly callId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly toolMetadata?: unknown;
  readonly messages: readonly ModelMessage[];
  readonly policyRevision: string;
  readonly retry?: SandboxRetryPlan;
}

interface ProposedAction {
  action: unknown;
  authority: unknown;
  category: AuthorizationReviewKind;
  requirement: ExecApprovalRequirement;
  details?: string[];
  sandboxDenial?: AtomicCallPlan["sandboxDenial"];
}

function propose(
  call: AtomicCallPlanInput,
  input: unknown,
  policy: ToolPolicy,
  commands: CommandSessions,
): ProposedAction {
  const { toolName, retry } = call;
  if (retry && toolName !== "bash") throw new Error("sandbox retry requires an original Bash command");
  if (toolName === "bash") {
    const args = bashArgs.parse(input);
    if (args.session_id !== undefined) {
      if (retry) throw new Error("sandbox retry requires an original Bash command");
      const authority = terminalAuthority(commands, args.session_id, policy.profile);
      return {
        action: { toolName, input: args },
        authority,
        category: "terminal-input",
        requirement: stdinRequirement(authority, args.stdin ?? "", policy),
        details: [
          `Terminal ${args.session_id}: ${JSON.stringify(authority.launch.command)}`,
          `Input: ${JSON.stringify(args.stdin ?? "")}`,
        ],
      };
    }
    const command = commandForPolicy(args);
    const original = { toolName, input: command };
    const baseline = policy.bash(command);
    if (
      retry &&
      (retry.callId !== call.callId ||
        retry.originalActionDigest !== canonicalDigest(original) ||
        retry.originalAuthorityDigest !== canonicalDigest(baseline.authority) ||
        retry.originalPolicyRevision !== call.policyRevision)
    )
      throw new Error("sandbox retry no longer matches the original Attempt");
    const { authority, requirement } = retry ? policy.bash(command, retry) : baseline;
    return {
      authority,
      requirement,
      action: retry ? { ...original, sandboxRetry: retry } : original,
      category: retry
        ? "sandbox-escalation"
        : requirement.type === "needs-human-approval"
          ? "dangerous-command"
          : "exec-policy-rule",
      sandboxDenial: !retry && authority.sandboxed ? "retry-exact-file-with-approval" : "terminal",
      details: retry ? [`Requested additional permissions: ${JSON.stringify(retry.additionalPermissions)}`] : undefined,
    };
  }
  if (toolName === "read_file" || toolName === "write_file" || toolName === "apply_patch")
    return { action: input, ...policy.file(toolName, input), category: "file-authority" };
  return { action: input, authority: { toolName, input }, ...policy.manifest(call.toolMetadata) };
}

/** Plan and review one immutable action. Only the Session machine commits the decision. */
export async function planToolCall(
  call: AtomicCallPlanInput,
  policy: ToolPolicy,
  commands: CommandSessions,
  reviewer?: ApprovalReviewer,
): Promise<AtomicCallPlan> {
  const { callId, toolName, policyRevision } = call;
  const input = frozenSnapshot(call.input ?? {});
  const review = (candidate: ProposedAction) =>
    reviewAction(
      policy.mode,
      reviewer,
      callId,
      Object.freeze({ toolName, action: candidate.action, authority: candidate.authority, policyRevision }),
      call.messages,
      candidate.category,
      candidate.requirement,
    );
  if (toolName === "request_permissions") {
    if (call.retry) throw new Error("request_permissions cannot be a sandbox retry");
    const request = requestPermissionsArgs.parse(input);
    const authority = frozenSnapshot(permissionsFromRequest(request));
    const status = await review({
      action: input,
      authority,
      requirement: policy.permissionRequest(request),
      category: "permission-request",
    });
    const decision: ExecutionPolicyDecision =
      status.type === "approved" || status.type === "not-applicable"
        ? { type: "grant", scope: request.scope }
        : status.type === "user-approval"
          ? {
              type: "permission-grant",
              scope: request.scope,
              subjectRevision: 1,
              interactionId: `permission_${canonicalDigest({ callId, authority, policyRevision, scope: request.scope })}`,
              request: canonicalPermissionGrantRequest(
                [
                  status.reason ?? request.justification,
                  `Permissions (${request.scope}): ${JSON.stringify(authority)}`,
                ].join("\n"),
              ),
            }
          : { type: "deny", policy: policyRevision, reason: status.reason ?? "permission request denied by policy" };
    return { action: input, authority, input, decision, sandboxDenial: "terminal" };
  }
  let candidate: ProposedAction;
  try {
    candidate = frozenSnapshot(propose(call, input, policy, commands));
  } catch (error) {
    if (call.retry) throw error;
    return {
      action: input,
      authority: null,
      input,
      sandboxDenial: "terminal",
      decision: {
        type: "deny",
        policy: policyRevision,
        reason: error instanceof Error ? error.message : "tool admission failed",
      },
    };
  }
  const { action, authority } = candidate;
  const status = await review(candidate);
  const decision: ExecutionPolicyDecision =
    status.type === "not-applicable" || status.type === "approved"
      ? { type: "allow", policy: policyRevision }
      : status.type === "user-approval"
        ? {
            type: "approval",
            subjectRevision: 1,
            interactionId: `approval_${canonicalDigest({ action, authority, callId, policyRevision })}`,
            request: canonicalApprovalRequest(
              [status.reason ?? `Allow ${toolName}?`, ...(candidate.details ?? [])].join("\n"),
            ),
          }
        : { type: "deny", policy: policyRevision, reason: status.reason ?? "tool execution denied by policy" };
  return { action, authority, decision, input, sandboxDenial: candidate.sandboxDenial ?? "terminal" };
}
