import {
  TurnPreparationRejectedError,
  validateResolvedSnapshot,
  type ResolvedTurnPluginSnapshot,
} from "@repo/runtime-core";
import { z } from "zod";

import type { RuntimeProviderCapability, TurnCapabilities } from "../../application/agent/runs/capabilities.js";
import { sessionProduct } from "../../application/product.js";
import { getServerSettings } from "../../config/server.js";
import { toolGrantSchema, providerCapabilitySchema } from "../provider/capability.js";

const skillFileSchema = z.union([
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

const renewedTurnCapabilitiesSchema = z
  .object({
    provider: providerCapabilitySchema,
    toolGrant: toolGrantSchema,
    plugins: z.unknown().transform((value, context): ResolvedTurnPluginSnapshot => {
      try {
        validateResolvedSnapshot(value as ResolvedTurnPluginSnapshot);
        return value as ResolvedTurnPluginSnapshot;
      } catch (error) {
        context.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "invalid plugin snapshot",
        });
        return z.NEVER;
      }
    }),
    skills: z
      .array(
        z
          .object({
            id: z.string().min(1).max(128),
            name: z.string().min(1).max(128),
            description: z.string().max(4_096),
            body: z.string().min(1).max(1_048_576),
            files: z.record(z.string().min(1).max(1_024), skillFileSchema),
          })
          .strict(),
      )
      .max(64),
    memories: z
      .array(
        z
          .object({
            id: z.string().min(1).max(32),
            category: z.string().min(1).max(40),
            content: z.string().min(1).max(2_000),
            confidence: z.number().int().min(0).max(100),
          })
          .strict(),
      )
      .max(64),
  })
  .strict();

type ModelSelection = { providerId: string; model: string };

export function matchesModel(provider: Pick<RuntimeProviderCapability, "id" | "model">, selected: ModelSelection) {
  return provider.id === selected.providerId && provider.model === selected.model;
}

function productServiceUrl(sessionId: string) {
  const settings = getServerSettings();
  const product = sessionProduct(sessionId);
  if (!settings.productTokens[product]) throw new TurnPreparationRejectedError("Session product is not configured");
  return product === "canvas" ? settings.canvasServiceUrl : settings.chatServiceUrl;
}

export async function resolveStepProvider(
  sessionId: string,
  selected: ModelSelection,
  current: RuntimeProviderCapability,
  signal?: AbortSignal,
  userId?: string,
): Promise<RuntimeProviderCapability> {
  if (matchesModel(current, selected)) return current;
  const { providerId } = selected;
  const settings = getServerSettings();
  const response = await fetch(
    `${productServiceUrl(sessionId)}/internal/sessions/${encodeURIComponent(sessionId)}/providers/${encodeURIComponent(providerId)}`,
    {
      method: "POST",
      signal,
      redirect: "error",
      headers: {
        ...(userId ? { "X-Authenticated-User-ID": userId } : {}),
        "X-Caller-Service": "runtime",
        "X-Internal-Token": settings.internalApiToken,
      },
    },
  );
  if (!response.ok) throw new Error(`Step provider authorization failed (HTTP ${response.status})`);
  const capability = providerCapabilitySchema.parse(await response.json());
  if (!matchesModel(capability, selected) || (capability.providerKind ?? "chat") !== "chat")
    throw new Error("Step provider authorization returned a different model provider");
  return capability;
}

export async function renewTurnCapabilities(
  sessionId: string,
  providerId: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
  userId?: string,
): Promise<TurnCapabilities> {
  const settings = getServerSettings();
  const response = await fetcher(
    `${productServiceUrl(sessionId)}/internal/sessions/${encodeURIComponent(sessionId)}/capabilities`,
    {
      method: "POST",
      signal,
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(userId ? { "X-Authenticated-User-ID": userId } : {}),
        "X-Caller-Service": "runtime",
        "X-Internal-Token": settings.internalApiToken,
      },
      body: JSON.stringify({
        provider_id: providerId,
      }),
    },
  );
  if (!response.ok)
    throw TurnPreparationRejectedError.forCapabilityResponse(
      response.status,
      `Turn capability authorization failed (HTTP ${response.status})`,
    );
  const parsed = renewedTurnCapabilitiesSchema.safeParse(await response.json());
  if (!parsed.success)
    throw new TurnPreparationRejectedError("Turn capability authorization returned an invalid snapshot");
  const capabilities = parsed.data;
  if (capabilities.provider.id !== providerId || (capabilities.provider.providerKind ?? "chat") !== "chat") {
    throw new TurnPreparationRejectedError("Turn capability authorization returned a different model provider");
  }
  return capabilities;
}
