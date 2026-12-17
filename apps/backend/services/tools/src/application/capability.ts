import { z } from "zod";
export const actorSchema = z.strictObject({
  userId: z.string().min(1),
  workspaceId: z.string().min(1),
  tenantId: z.string().min(1),
});
export type Actor = z.infer<typeof actorSchema>;
export const mediaProviderCapabilitySchema = z.strictObject({
  actor: actorSchema,
  id: z.string().min(1),
  model: z.string().min(1),
  providerKind: z.enum(["image", "video"]),
});
export type MediaProviderCapability = z.infer<typeof mediaProviderCapabilitySchema>;
export interface MediaCapabilities {
  providers: Array<MediaProviderCapability & { isDefault: boolean }>;
}
