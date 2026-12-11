import type { ModelMessage } from "ai";

import {
  compileAuthorizationMode,
  type AuthorizationMode,
  type AuthorizationReviewKind,
} from "../policy/authorization-mode.js";
import type { ExecApprovalRequirement } from "../policy/exec-policy.js";
import type { ApprovalReviewer, ApprovalReviewRequest } from "./reviewer.js";

type ReviewStatus = { type: "not-applicable" | "approved" | "denied" | "user-approval"; reason?: string };
export async function reviewAction(
  mode: AuthorizationMode,
  reviewer: ApprovalReviewer | undefined,
  toolCallId: string,
  action: ApprovalReviewRequest["action"],
  messages: readonly ModelMessage[],
  category: AuthorizationReviewKind,
  requirement: ExecApprovalRequirement,
  signal?: AbortSignal,
): Promise<ReviewStatus> {
  if (requirement.type === "skip") return { type: "not-applicable" };
  if (requirement.type === "forbidden") return { type: "denied", reason: requirement.reason };
  const preset = compileAuthorizationMode(mode);
  if (preset.approvalPolicy === "never") return { type: "denied", reason: "required approval is disabled" };
  if (requirement.type === "needs-human-approval" || preset.approvalsReviewer === "user")
    return { type: "user-approval", reason: requirement.reason ?? undefined };
  if (!reviewer) return { type: "denied", reason: "automatic risk reviewer is unavailable" };
  const reviewed = await reviewer
    .review(
      {
        toolCallId,
        category,
        reason: requirement.reason ?? "operation requires approval",
        action,
        messages,
      },
      signal,
    )
    .catch((error: unknown) => ({
      outcome: "error" as const,
      reason: `reviewer invocation for ${toolCallId} failed (${error instanceof Error ? error.name : "unknown error"})`,
    }));
  switch (reviewed.outcome) {
    case "approve":
      return { type: "approved" as const, reason: reviewed.reason };
    case "deny":
      return { type: "denied" as const, reason: reviewed.reason };
    case "error":
      return { type: "denied" as const, reason: `automatic risk review failed: ${reviewed.reason}` };
  }
}
