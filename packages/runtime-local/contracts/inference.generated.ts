// Generated from schemas/desktop/inference.ts by just sync. Do not edit.
import { z } from "zod";
export const modelRequestMaxBytes = 28027563;
export const modelEventMaxBytes = 8388608;
export const reasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

export const modelConfigSchema = z.strictObject({
  providerId: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  model: z.string().min(1),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  supportsImageInput: z.boolean(),
});
export type InferenceConfig = z.infer<typeof modelConfigSchema> & {
  reasoningEffort: ReasoningEffort;
  instructions: string;
};
