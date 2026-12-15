import { StorageClient } from "@backend/platform-node/storage";

import { getWorkerSettings } from "../../config/worker.js";

export async function providerReferenceUrl(
  input: {
    assetId: string;
    revisionId: string;
    maxDim?: number;
    signal: AbortSignal;
  },
  settings = getWorkerSettings(),
): Promise<string> {
  const client = new StorageClient(settings.storageRpcTarget, settings.internalApiToken, "tools");
  input.signal.throwIfAborted();
  if (settings.publicGatewayOrigin) {
    const delivery = await client.mintDelivery(input);
    return new URL(delivery.url, settings.publicGatewayOrigin).href;
  }
  if (!input.maxDim) throw new Error("Audio and video references require a provider-reachable PUBLIC_GATEWAY_URL");
  const stream = await client.content(input);
  const bytes = await new Response(stream).arrayBuffer();
  return `data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}`;
}
