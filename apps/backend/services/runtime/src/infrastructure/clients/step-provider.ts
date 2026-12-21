import { TurnPreparationRejectedError } from "@repo/runtime-core";

import {
  type RuntimeProviderCapability,
  type TurnCapabilities,
  matchesModel,
  type ModelSelection,
} from "../../application/agent/runs/capabilities.js";
import { capabilitiesSchema, providerCapabilitySchema } from "../../application/capability.js";
import { sessionProduct } from "../../application/product.js";
import { getServerSettings } from "../../config/server.js";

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
  const parsed = capabilitiesSchema.safeParse(await response.json());
  if (!parsed.success)
    throw new TurnPreparationRejectedError("Turn capability authorization returned an invalid snapshot");
  const capabilities = parsed.data;
  if (capabilities.provider.id !== providerId || (capabilities.provider.providerKind ?? "chat") !== "chat") {
    throw new TurnPreparationRejectedError("Turn capability authorization returned a different model provider");
  }
  return capabilities;
}
