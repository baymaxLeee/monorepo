import { getServerSettings } from "../../config/server.js";
import { providerCapabilitySchema } from "../provider/capability.js";

export async function resolveStepProvider(sessionId: string, providerId: string, signal?: AbortSignal) {
  const settings = getServerSettings();
  const response = await fetch(
    `${settings.chatServiceUrl}/internal/sessions/${encodeURIComponent(sessionId)}/providers/${encodeURIComponent(providerId)}`,
    {
      method: "POST",
      signal,
      redirect: "error",
      headers: { "X-Caller-Service": "runtime", "X-Internal-Token": settings.internalApiToken },
    },
  );
  if (!response.ok) throw new Error(`Step provider authorization failed (HTTP ${response.status})`);
  const capability = providerCapabilitySchema.parse(await response.json());
  if (capability.id !== providerId || (capability.providerKind ?? "chat") !== "chat")
    throw new Error("Step provider authorization returned a different model provider");
  return capability;
}
