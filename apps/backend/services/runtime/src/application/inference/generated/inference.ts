// Generated from schemas/desktop/inference.ts by just sync. Do not edit.
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { z } from "zod";

/** Serialized inference envelope including inline attachments (20 MiB before Base64) and JSON overhead. */
export const inferenceRequestMaxBytes = Math.ceil((20 * 1024 * 1024 * 4) / 3) + 64 * 1024;

/** Maximum UTF-8 bytes in one NDJSON record, including the newline. */
export const inferenceRecordMaxBytes = 8 * 1024 * 1024;

export const reasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

// Constrained SDK provider protocol. Remote URLs, stored references, hosted
// tools and client-controlled provider options do not cross this boundary.
const text = z.strictObject({ type: z.literal("text"), text: z.string() });
const reasoning = z.strictObject({ type: z.literal("reasoning"), text: z.string() });
const inlineFile = z.strictObject({
  type: z.literal("file"),
  mediaType: z.string().max(200),
  filename: z.string().max(255).optional(),
  data: z.union([
    z.strictObject({ type: z.literal("data"), data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/) }),
    z.strictObject({ type: z.literal("text"), text: z.string() }),
  ]),
});
const resultOutput = z.union([
  z.strictObject({ type: z.enum(["text", "error-text"]), value: z.string() }),
  z.strictObject({ type: z.enum(["json", "error-json"]), value: z.json() }),
  z.strictObject({ type: z.literal("execution-denied"), reason: z.string().optional() }),
  z.strictObject({ type: z.literal("content"), value: z.array(z.union([text, inlineFile])) }),
]);
const toolResult = z.strictObject({
  type: z.literal("tool-result"),
  toolCallId: z.string(),
  toolName: z.string(),
  output: resultOutput,
});
const toolCall = z.strictObject({
  type: z.literal("tool-call"),
  toolCallId: z.string(),
  toolName: z.string(),
  input: z.json(),
  providerExecuted: z.literal(false).optional(),
});
const prompt = z
  .array(
    z.union([
      z.strictObject({ role: z.literal("system"), content: z.string() }),
      z.strictObject({ role: z.literal("user"), content: z.array(z.union([text, inlineFile])) }),
      z.strictObject({
        role: z.literal("assistant"),
        content: z.array(z.union([text, reasoning, inlineFile, toolCall, toolResult])),
      }),
      z.strictObject({ role: z.literal("tool"), content: z.array(toolResult) }),
    ]),
  )
  .min(1);

export const inferenceRequestSchema = z.strictObject({
  requestId: z.string().uuid(),
  providerId: z.string().min(1).max(32),
  reasoningEffort: reasoningEffortSchema,
  model: z.string().min(1).max(200),
  options: z.strictObject({
    prompt,
    maxOutputTokens: z.number().int().positive(),
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    reasoning: z.enum(["provider-default", "none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    responseFormat: z
      .union([
        z.strictObject({ type: z.literal("text") }),
        z.strictObject({
          type: z.literal("json"),
          schema: z.record(z.string(), z.json()).optional(),
          name: z
            .string()
            .regex(/^[a-zA-Z0-9_-]+$/)
            .max(128)
            .optional(),
          description: z.string().max(1_000).optional(),
        }),
      ])
      .optional(),
    tools: z
      .array(
        z.union([
          z.strictObject({
            type: z.literal("function"),
            name: z
              .string()
              .regex(/^[a-zA-Z0-9_-]+$/)
              .max(128),
            description: z.string().optional(),
            inputSchema: z.record(z.string(), z.json()),
            strict: z.boolean().optional(),
            inputExamples: z.array(z.strictObject({ input: z.record(z.string(), z.json()) })).optional(),
          }),
          z.strictObject({
            type: z.literal("provider"),
            id: z.literal("openai.custom"),
            name: z.literal("apply_patch"),
            args: z.strictObject({
              description: z.string(),
              format: z.strictObject({
                type: z.literal("grammar"),
                syntax: z.literal("lark"),
                definition: z.string().max(4096),
              }),
            }),
          }),
        ]),
      )
      .max(128)
      .optional(),
    toolChoice: z
      .union([
        z.strictObject({ type: z.enum(["auto", "none", "required"]) }),
        z.strictObject({ type: z.literal("tool"), toolName: z.string() }),
      ])
      .optional(),
  }),
});
export type InferenceRequest = z.infer<typeof inferenceRequestSchema>;
export function modelOptions(request: InferenceRequest): LanguageModelV4CallOptions {
  return request.options;
}

const modelNetworkFailureReasonSchema = z.enum([
  "dns",
  "timeout",
  "connection_reset",
  "incomplete_stream",
  "provider_unavailable",
]);

export const inferenceRelayErrorSchema = z.discriminatedUnion("code", [
  z.strictObject({
    code: z.literal("model_connection_failed"),
    message: z.string().min(1).max(200),
    retryable: z.literal(true),
    reason: modelNetworkFailureReasonSchema,
  }),
  z.strictObject({
    code: z.literal("model_stream_interrupted"),
    message: z.string().min(1).max(200),
    retryable: z.literal(false),
    reason: z.literal("protocol"),
  }),
  z.strictObject({
    code: z.enum(["context_length_exceeded", "model_request_too_large"]),
    message: z.string().min(1).max(200),
    retryable: z.literal(false),
    reason: z.literal("context"),
  }),
  z.strictObject({
    code: z.enum([
      "USER_TOKEN_QUOTA_EXCEEDED",
      "USER_TOKEN_QUOTA_EXHAUSTED",
      "USER_TOKEN_QUOTA_RESERVED",
      "USER_TOKEN_QUOTA_UNAVAILABLE",
    ]),
    message: z.string().min(1).max(200),
    retryable: z.literal(false),
    reason: z.literal("quota"),
  }),
  z.strictObject({
    code: z.literal("model_request_rejected"),
    message: z.string().min(1).max(200),
    retryable: z.literal(false),
    reason: z.literal("request"),
  }),
]);
export type InferenceRelayError = z.infer<typeof inferenceRelayErrorSchema>;

export const inferenceConfigSchema = z.strictObject({
  providerId: z.string(),
  providerName: z.string(),
  reasoningEffort: reasoningEffortSchema,
  model: z.string(),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  instructions: z.string(),
});
export type InferenceConfig = z.infer<typeof inferenceConfigSchema>;
