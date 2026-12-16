// Each review starts with the complete frozen action and its attributed evidence.
import { getTopLevelMediaType } from "@ai-sdk/provider-utils";
import { Output, type ModelMessage, type FilePart, type ImagePart, type UserContent } from "ai";

import { estimateModelContextTokens } from "../../context/active-context.js";
import { estimateTextTokens } from "../../context/token-estimate.js";
import { reviewAssessmentSchema } from "./assessment.js";
import { inspectionTokens } from "./inspection.js";
import { REVIEW_INSTRUCTIONS } from "./instructions.js";
import type { ApprovalReviewRequest } from "./reviewer.js";
import type { TranscriptEntry } from "./transcript.js";

type Attachment = FilePart | ImagePart;
const MAX_TRANSCRIPT_IMAGES = 4;
const MAX_TRANSCRIPT_IMAGE_BYTES = 8 * 1024 * 1024;

function imageBytes(part: Attachment) {
  const data = part.type === "image" ? part.image : part.data;
  const value = typeof data === "object" && "type" in data && data.type === "data" && "data" in data ? data.data : data;
  if (typeof value === "string") return Buffer.byteLength(value);
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return 4 * Math.ceil(value.byteLength / 3);
  if (value instanceof URL) return Buffer.byteLength(value.href);
  return Buffer.byteLength(JSON.stringify(value));
}

function transcriptEvidence(transcript: readonly TranscriptEntry[]): Exclude<UserContent, string> {
  const evidence: Exclude<UserContent, string> = [];
  // Keep the newest fitting images, without moving them away from their authors.
  const images: { position: number; bytes: number }[] = [];
  let retainedBytes = 0;
  const omit = (position: number, bytes: number) => {
    evidence[position] = { type: "text", text: JSON.stringify({ omittedImageBytes: bytes }) };
  };
  const attach = (part: Attachment) => {
    const position = evidence.push(part) - 1;
    if (part.type === "file" && getTopLevelMediaType(part.mediaType) !== "image") return;
    const bytes = imageBytes(part);
    if (bytes > MAX_TRANSCRIPT_IMAGE_BYTES) return omit(position, bytes);
    while (images.length >= MAX_TRANSCRIPT_IMAGES || retainedBytes + bytes > MAX_TRANSCRIPT_IMAGE_BYTES) {
      const oldest = images.shift()!;
      retainedBytes -= oldest.bytes;
      omit(oldest.position, oldest.bytes);
    }
    retainedBytes += bytes;
    images.push({ position, bytes });
  };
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
        attach(part.type === "reasoning-file" ? { ...part, type: "file" } : part);
      } else if (part.type === "tool-result" && part.output.type === "content") {
        // Media stays an attachment when the SDK uses its native file representation.
        record({ type: part.type, toolName: part.toolName, toolCallId: part.toolCallId });
        for (const item of part.output.value) {
          if (item.type === "file") {
            record({ type: item.type, toolCallId: part.toolCallId });
            attach(item);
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
  return estimateReviewInput([
    { role: "user", content: request ? reviewEvidence(request, transcript) : transcriptEvidence(transcript) },
  ]);
}

export async function estimateReviewInput(messages: readonly ModelMessage[]) {
  return (
    inspectionTokens +
    (await formatTokens) +
    estimateModelContextTokens([{ role: "system", content: REVIEW_INSTRUCTIONS }, ...messages])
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
