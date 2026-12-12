// Only a completed assessment can authorize execution.
import type { FinishReason } from "ai";

import type { ApprovalReviewDecision, ReviewAssessment } from "./assessment.js";

export function completeReview(
  assessment: ReviewAssessment,
  finishReason: FinishReason,
  hasCalls: boolean,
): ApprovalReviewDecision {
  if (finishReason !== "stop" || hasCalls) throw new Error("Incomplete automatic review");
  const { risk_level: riskLevel, user_authorization: userAuthorization, rationale: reason } = assessment;
  // Enforce the product risk matrix even if model output contradicts its own classification.
  if (
    assessment.outcome === "allow" &&
    (riskLevel === "critical" ||
      (riskLevel === "high" && userAuthorization !== "medium" && userAuthorization !== "high"))
  ) {
    return {
      outcome: "deny",
      riskLevel,
      userAuthorization,
      reason: "The assessed risk exceeds the confirmed user authorization.",
    };
  }
  return { outcome: assessment.outcome === "allow" ? "approve" : "deny", riskLevel, userAuthorization, reason };
}
