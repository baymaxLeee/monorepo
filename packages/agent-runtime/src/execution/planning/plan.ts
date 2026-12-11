import type { ModelMessage } from "ai";

import { canonicalDigest, frozenSnapshot } from "../../protocol/canonical.js";
import { canonicalApprovalRequest, canonicalPermissionGrantRequest } from "../../session/machine/responses.js";
import { requestPermissionsArgs } from "../../tools/execution/request-permissions.js";
import { bashArgs, commandForPolicy } from "../../tools/execution/shell-tools.js";
import { reviewAction } from "../approval/resolution.js";
import type { ApprovalReviewer } from "../approval/reviewer.js";
import type { ExecutionPolicyDecision } from "../authorization/permit.js";
import type { AuthorizationReviewKind } from "../policy/authorization-mode.js";
import type { ExecApprovalRequirement } from "../policy/exec-policy.js";
import type { ToolPolicy } from "../policy/tool-policy.js";
import type { CommandSessions } from "../unified-exec/command-sessions.js";
import { terminalAuthority, stdinRequirement } from "../unified-exec/stdin-approval.js";

export interface PlannedCall {
  readonly action: unknown;
  readonly authority: unknown;
  readonly decision: ExecutionPolicyDecision;
  readonly input: unknown;
}

export interface ToolPlanInput {
  readonly callId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly toolMetadata?: unknown;
  readonly messages: readonly ModelMessage[];
  readonly policyRevision: string;
}

interface ProposedAction {
  action: unknown;
  authority: unknown;
  category: AuthorizationReviewKind;
  requirement: ExecApprovalRequirement;
  details?: string[];
  prompt?: string;
  proposedExecPolicyAmendment?: { readonly command: readonly string[] };
}

function propose(call: ToolPlanInput, input: unknown, policy: ToolPolicy, commands: CommandSessions): ProposedAction {
  const { toolName } = call;
  if (toolName === "bash") {
    const args = bashArgs.parse(input);
    if (args.session_id !== undefined) {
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
    const { authority, requirement, proposedExecPolicyAmendment } = policy.bash(command);
    return {
      authority,
      requirement,
      proposedExecPolicyAmendment,
      action: original,
      prompt: command.justification,
      category: "exec-policy-rule",
    };
  }
  if (toolName === "read_file" || toolName === "write_file" || toolName === "apply_patch")
    return { action: input, ...policy.file(toolName, input), category: "file-authority" };
  return { action: input, authority: { toolName, input }, ...policy.manifest(call.toolMetadata) };
}

/** Plan and review one immutable action. Only the Session machine commits the decision. */
export async function planToolCall(
  call: ToolPlanInput,
  policy: ToolPolicy,
  commands: CommandSessions,
  reviewer?: ApprovalReviewer,
): Promise<PlannedCall> {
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
    const request = requestPermissionsArgs.parse(input);
    const authority = frozenSnapshot(request.permissions);
    const status = await review({
      action: input,
      authority,
      requirement: policy.permissionRequest(request),
      category: "permission-request",
    });
    const decision: ExecutionPolicyDecision =
      status.type === "approved"
        ? { type: "grant" }
        : status.type === "not-applicable"
          ? { type: "permissions-covered" }
          : status.type === "user-approval"
            ? {
                type: "permission-grant",
                subjectRevision: 1,
                interactionId: `permission_${canonicalDigest({ callId, authority, policyRevision })}`,
                request: canonicalPermissionGrantRequest(
                  [status.reason ?? request.reason, `Permissions: ${JSON.stringify(authority)}`].join("\n"),
                ),
              }
            : { type: "deny", policy: policyRevision, reason: status.reason ?? "permission request denied by policy" };
    return { action: input, authority, input, decision };
  }
  let candidate: ProposedAction;
  try {
    candidate = frozenSnapshot(propose(call, input, policy, commands));
  } catch (error) {
    return {
      action: input,
      authority: null,
      input,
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
              [candidate.prompt ?? status.reason ?? `Allow ${toolName}?`, ...(candidate.details ?? [])].join("\n"),
              candidate.requirement.type === "needs-human-approval" || candidate.category === "terminal-input"
                ? "once"
                : candidate.proposedExecPolicyAmendment,
            ),
          }
        : { type: "deny", policy: policyRevision, reason: status.reason ?? "tool execution denied by policy" };
  return { action, authority, decision, input };
}
