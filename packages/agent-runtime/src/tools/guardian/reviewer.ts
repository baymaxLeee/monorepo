import type { LanguageModel } from "ai";
import { Output, streamText } from "ai";

import type { AuthorizationReviewKind } from "../../execution/policy/authorization-mode.js";
import { ToolExecutionScheduler } from "../parallel.js";
import { reviewAssessmentSchema, type ApprovalReviewDecision } from "./assessment.js";
import { completeReview } from "./completion.js";
import { REVIEW_INSTRUCTIONS } from "./instructions.js";
import { reviewEvidence } from "./prompt.js";
import type { TranscriptEntry } from "./transcript.js";

export interface ApprovalReviewRequest {
  toolCallId: string;
  category: AuthorizationReviewKind;
  reason: string;
  action: {
    toolName: string;
    action: unknown;
    authority: unknown;
    policyRevision: string;
  };
}

export interface ApprovalReviewer {
  review(request: ApprovalReviewRequest, signal?: AbortSignal): Promise<ApprovalReviewDecision>;
}

/**
 * The reviewer may describe a provider request, but it never owns provider
 * execution. A Host must route the sample through a durable ContextChange and
 * ModelRun before invoking the supplied function.
 */
export type ApprovalReviewModelRunner = <T extends { readonly usage: unknown }>(
  request: ApprovalReviewRequest,
  invoke: () => Promise<T>,
) => Promise<T>;

export function createModelApprovalReviewer(
  model: () => LanguageModel,
  runModel: ApprovalReviewModelRunner,
  transcript: () => Promise<readonly TranscriptEntry[]>,
  signal?: () => AbortSignal | undefined,
): ApprovalReviewer {
  // Serialize reviews that share the Turn's persisted review context.
  const reviewer = new ToolExecutionScheduler();
  return {
    async review(request, requestSignal) {
      const turnSignal = signal?.();
      const deadline = AbortSignal.any([
        AbortSignal.timeout(90_000),
        ...(requestSignal ? [requestSignal] : []),
        ...(turnSignal ? [turnSignal] : []),
      ]);
      const result = await reviewer.run(
        false,
        () =>
          runModel(request, async () => {
            const stream = streamText({
              model: model(),
              instructions: REVIEW_INSTRUCTIONS,
              messages: [{ role: "user", content: reviewEvidence(request, await transcript()) }],
              output: Output.object({
                name: "approval_review",
                schema: reviewAssessmentSchema,
              }),
              maxRetries: 0,
              abortSignal: deadline,
            });
            const [output, usage, finishReason, calls] = await Promise.all([
              stream.output,
              stream.usage,
              stream.finishReason,
              stream.toolCalls,
            ]);
            deadline.throwIfAborted();
            return { decision: completeReview(output, finishReason, calls.length > 0), usage };
          }),
        deadline,
      );
      return result.decision;
    },
  };
}
