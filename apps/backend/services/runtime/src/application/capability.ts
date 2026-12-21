import { z } from "zod";

export const memoryContextSchema = z
  .object({ personal: z.string().max(65_536).nullable(), topics: z.array(z.string().min(1).max(128)) })
  .strict()
  .nullable();
export const toolGrantSchema = z.string().min(1);
export type ToolGrant = z.infer<typeof toolGrantSchema>;
export const providerCapabilitySchema = z
  .object({
    id: z.string().min(1).max(32),
    model: z.string().min(1).max(128),
    baseUrl: z.url().max(2_048),
    accessToken: z.string().min(1).max(16_384),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().nonnegative(),
    supportsImageInput: z.boolean(),
    providerKind: z.string().max(64).optional(),
  })
  .strict();
