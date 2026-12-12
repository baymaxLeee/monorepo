// AI SDK owns JSON decoding.
import { z } from "zod";

export const reviewAssessmentSchema = z.object({
  risk_level: z.enum(["low", "medium", "high", "critical"]),
  user_authorization: z.enum(["unknown", "low", "medium", "high"]),
  outcome: z.enum(["allow", "deny"]),
  rationale: z.string().trim().min(1),
});

export type ReviewAssessment = z.infer<typeof reviewAssessmentSchema>;
export interface ApprovalReviewDecision {
  outcome: "approve" | "deny";
  riskLevel: ReviewAssessment["risk_level"];
  userAuthorization: ReviewAssessment["user_authorization"];
  reason: string;
}
