// Each review receives one complete AI SDK request.
import { Output, type UserContent } from "ai";

import { estimateModelContextTokens } from "../../context/active-context.js";
import { estimateTextTokens } from "../../context/token-estimate.js";
import { reviewAssessmentSchema } from "./assessment.js";
import { REVIEW_INSTRUCTIONS } from "./instructions.js";
import type { ApprovalReviewRequest } from "./reviewer.js";
import type { TranscriptEntry } from "./transcript.js";

function transcriptEvidence(transcript: readonly TranscriptEntry[]): Exclude<UserContent, string> {
  const evidence: Exclude<UserContent, string> = [];
  for (const [index, message] of transcript.entries()) {
    const record = (content: unknown) => {
      evidence.push({ type: "text", text: JSON.stringify({ index, author: message.author, content }) });
    };
    if (typeof message.content === "string") {
      record(message.content);
      continue;
    }
    for (const part of message.content) {
      if (part.type === "file" || part.type === "image" || part.type === "reasoning-file") {
        record({ type: part.type });
        evidence.push(part.type === "reasoning-file" ? { ...part, type: "file" } : part);
      } else if (part.type === "tool-result" && part.output.type === "content") {
        // Media stays an attachment when the SDK uses its native file representation.
        record({ type: part.type, toolName: part.toolName, toolCallId: part.toolCallId });
        for (const item of part.output.value) {
          if (item.type === "file") {
            record({ type: item.type, toolCallId: part.toolCallId });
            evidence.push(item);
          } else {
            record(item);
          }
        }
      } else {
        if (part.type === "tool-approval-request" || part.type === "tool-approval-response") {
          record({
            type: part.type,
            approvalId: part.approvalId,
            ...(part.type === "tool-approval-request"
              ? { toolCallId: part.toolCallId }
              : { approved: part.approved, reason: part.reason }),
          });
        } else {
          const { providerOptions: _providerOptions, ...content } = part;
          record(content);
        }
      }
    }
  }
  return evidence;
}

export const reviewOutput = Output.object({ name: "approval_review", schema: reviewAssessmentSchema });
const formatTokens = reviewOutput.responseFormat.then((format) => estimateTextTokens(JSON.stringify(format)));

/** The action is only known after sampling. Budget the same structured output in both phases. */
export async function estimateReviewTokens(transcript: readonly TranscriptEntry[], request?: ApprovalReviewRequest) {
  return (
    (await formatTokens) +
    estimateModelContextTokens([
      { role: "system", content: REVIEW_INSTRUCTIONS },
      { role: "user", content: request ? reviewEvidence(request, transcript) : transcriptEvidence(transcript) },
    ])
  );
}

/** Guardian consumes attributed evidence in a fresh model request, including calls still awaiting approval. */
export function reviewEvidence(
  request: ApprovalReviewRequest,
  transcript: readonly TranscriptEntry[],
): Exclude<UserContent, string> {
  const evidence = transcriptEvidence(transcript);
  evidence.push({
    type: "text",
    text: [
      ">>> APPROVAL REQUEST START",
      JSON.stringify({
        toolCallId: request.toolCallId,
        category: request.category,
        admissionReason: request.reason,
        action: request.action,
      }),
      ">>> APPROVAL REQUEST END",
    ].join("\n"),
  });
  return evidence;
}
