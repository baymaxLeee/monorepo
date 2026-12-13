import type { LanguageModel, LanguageModelUsage } from "ai";
import { streamText } from "ai";

import type { AuthorizationReviewKind } from "../../execution/policy/authorization-mode.js";
import { ToolExecutionScheduler } from "../parallel.js";
import type { ApprovalReviewDecision } from "./assessment.js";
import { completeReview } from "./completion.js";
import { REVIEW_INSTRUCTIONS } from "./instructions.js";
import { reviewEvidence, reviewOutput } from "./prompt.js";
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
export type ApprovalReviewModelRunner = <T extends { readonly usage: LanguageModelUsage }>(
  request: ApprovalReviewRequest,
  invoke: () => Promise<T>,
) => Promise<T>;

export function createModelApprovalReviewer(
  model: () => LanguageModel,
  runModel: ApprovalReviewModelRunner,
  transcript: (request: ApprovalReviewRequest, signal: AbortSignal) => Promise<readonly TranscriptEntry[]>,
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
        async () => {
          deadline.throwIfAborted();
          const content = reviewEvidence(request, await transcript(request, deadline));
          deadline.throwIfAborted();
          return runModel(request, async () => {
            deadline.throwIfAborted();
            let streamError: unknown;
            const stream = streamText({
              onError({ error }) {
                streamError ??= error;
              },
              model: model(),
              instructions: REVIEW_INSTRUCTIONS,
              messages: [{ role: "user", content }],
              output: reviewOutput,
              maxRetries: 0,
              abortSignal: deadline,
            });
            const [output, usage, finishReason, calls] = await Promise.all([
              stream.output,
              stream.usage,
              stream.finishReason,
              stream.toolCalls,
            ]).catch((error) => {
              throw streamError ?? error;
            });
            if (streamError !== undefined) throw streamError;
            deadline.throwIfAborted();
            return { decision: completeReview(output, finishReason, calls.length > 0), usage };
          });
        },
        deadline,
      );
      return result.decision;
    },
  };
}
