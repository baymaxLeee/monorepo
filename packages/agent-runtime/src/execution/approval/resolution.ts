import type { ModelMessage } from "ai";

import type { AuthorizationMode, AuthorizationReviewKind } from "../policy/authorization-mode.js";
import type { ExecApprovalRequirement } from "../policy/exec-policy.js";
import type { ApprovalReviewer, ApprovalReviewRequest } from "./reviewer.js";

type ReviewStatus = { type: "not-applicable" | "approved" | "denied" | "user-approval"; reason?: string };
function approvalStatus(requirement: ExecApprovalRequirement): ReviewStatus {
  switch (requirement.type) {
    case "skip":
      return { type: "not-applicable" };
    case "needs-approval":
    case "needs-human-approval":
      return { type: "user-approval" as const, ...(requirement.reason ? { reason: requirement.reason } : {}) };
    case "forbidden":
      return { type: "denied" as const, reason: requirement.reason };
  }
}

export async function reviewAction(
  mode: AuthorizationMode,
  reviewer: ApprovalReviewer | undefined,
  toolCallId: string,
  action: ApprovalReviewRequest["action"],
  messages: readonly ModelMessage[],
  category: AuthorizationReviewKind,
  requirement: ExecApprovalRequirement,
): Promise<ReviewStatus> {
  if (requirement.type !== "needs-approval" || mode !== "risk-based-approval" || !reviewer)
    return approvalStatus(requirement);
  const reviewed = await reviewer
    .review({
      toolCallId,
      category,
      reason: requirement.reason ?? "operation requires approval",
      action,
      messages,
    })
    .catch((error: unknown) => ({
      outcome: "error" as const,
      reason: `reviewer invocation for ${toolCallId} failed (${error instanceof Error ? error.name : "unknown error"})`,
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
