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

const skillFileSchema = z.discriminatedUnion("storageKind", [
  z.object({ storageKind: z.literal("inline"), mimeType: z.string().nullable(), content: z.string() }).strict(),
  z
    .object({
      storageKind: z.literal("asset"),
      mimeType: z.string().nullable(),
      assetId: z.string().min(1),
      revisionId: z.string().min(1),
      sizeBytes: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      url: z.string().min(1),
    })
    .strict(),
]);
const skillSnapshotSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(128),
    description: z.string().max(4_096),
    body: z.string().min(1).max(1_048_576),
    files: z.record(z.string().min(1).max(1_024), skillFileSchema),
  })
  .strict()
  .refine((skill) => Object.keys(skill.files).length <= 128, "a skill may contain at most 128 files");

export const resourceGrantsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  z.strictObject({
    token: z
      .string()
      .min(1)
      .max(16384)
      .regex(/^[a-zA-Z0-9_=-]+$/),
    expiresAt: z.iso.datetime({ offset: true }),
    bindings: z.record(z.string(), z.string().min(1).max(256)).optional(),
  }),
);
export type ResourceGrants = z.infer<typeof resourceGrantsSchema>;
export const capabilitiesSchema = z
  .object({
    provider: providerCapabilitySchema,
    toolGrant: toolGrantSchema,
    resourceGrants: resourceGrantsSchema,
    skills: z.array(skillSnapshotSchema).max(64),
    memory: memoryContextSchema,
  })
  .strict();
