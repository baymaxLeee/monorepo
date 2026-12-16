import { isRequestTooLarge, requestTooLarge } from "../context/overflow.js";
import type { ExecApprovalRequirement } from "../exec-policy.js";
import {
  compileAuthorizationMode,
  type AuthorizationMode,
  type AuthorizationReviewKind,
} from "../execution/policy/authorization-mode.js";
import type { ApprovalReviewer, ApprovalReviewRequest } from "./guardian/reviewer.js";

type ReviewStatus = { type: "not-applicable" | "approved" | "denied" | "user-approval"; reason?: string };
export async function reviewAction(
  mode: AuthorizationMode,
  reviewer: ApprovalReviewer | undefined,
  toolCallId: string,
  action: ApprovalReviewRequest["action"],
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
      },
      signal,
    )
    .catch((error: unknown) => ({
      outcome: "error" as const,
      reason: isRequestTooLarge(error)
        ? `reviewer invocation for ${toolCallId} failed: ${requestTooLarge.message}`
        : `reviewer invocation for ${toolCallId} failed (${error instanceof Error ? error.name : "unknown error"})`,
    }));
  switch (reviewed.outcome) {
    case "approve":
      return { type: "approved" as const, reason: reviewed.reason };
    case "deny":
      return {
        type: "denied",
        reason: [
          `Automatic review rejected the action. ${reviewed.reason}`,
          "Do not bypass this decision by changing tools or retrying indirectly. Continue unaffected work and use a safer approach where possible.",
          reviewed.riskLevel === "critical"
            ? "Stop this action. User consent cannot override this restriction."
            : "If completion still requires this action and policy permits it, explain the exact target and risk to the user and ask for explicit approval before proposing it again.",
        ].join("\n"),
      };
    case "error":
      return { type: "denied" as const, reason: `automatic risk review failed: ${reviewed.reason}` };
  }
}
