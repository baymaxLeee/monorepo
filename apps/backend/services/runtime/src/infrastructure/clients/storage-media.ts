import { getWorkerSettings } from "../../config/worker.js";
import { StorageClient, type StorageUploadBody } from "./storage.js";

export function uploadAsset(input: {
  filename: string;
  mediaType: string;
  category: string;
  body: StorageUploadBody;
  contentLength?: number;
  idempotencyKey: string;
  signal?: AbortSignal;
}) {
  const settings = getWorkerSettings();
  return new StorageClient(settings.storageRpcTarget, settings.internalApiToken).upload(input);
}

export async function claimTaskAsset(input: {
  taskId: string;
  slot: string;
  assetId: string;
  revisionId: string;
}): Promise<void> {
  const settings = getWorkerSettings();
  const client = new StorageClient(settings.storageRpcTarget, settings.internalApiToken);
  const claim = { ownerType: "runtime-task", ownerId: input.taskId, slot: input.slot, generation: 1 };
  await client.prepareClaim({
    ...claim,
    assetId: input.assetId,
    revisionId: input.revisionId,
    kind: "strong",
  });
  await client.activateClaim(claim);
}

export async function releaseTaskAsset(taskId: string, slot: string): Promise<void> {
  const settings = getWorkerSettings();
  await new StorageClient(settings.storageRpcTarget, settings.internalApiToken).releaseClaim({
    ownerType: "runtime-task",
    ownerId: taskId,
    slot,
    generation: 1,
  });
}

export async function providerReferenceUrl(
  input: {
    assetId: string;
    revisionId: string;
    maxDim?: number;
    signal: AbortSignal;
  },
  settings = getWorkerSettings(),
): Promise<string> {
  const client = new StorageClient(settings.storageRpcTarget, settings.internalApiToken);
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
