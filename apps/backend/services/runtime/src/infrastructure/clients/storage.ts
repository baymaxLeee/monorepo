import { StorageClient } from "@backend/platform-node/storage";

import { getServerSettings } from "../../config/server.js";
export {
  StorageClient,
  type StorageClaimIdentity,
  type StorageRevision,
  type StorageUploadBody,
} from "@backend/platform-node/storage";
let cached: StorageClient | undefined;
export function storageClient() {
  const settings = getServerSettings();
  return (cached ??= new StorageClient(settings.storageRpcTarget, settings.internalApiToken, "runtime"));
}

export function uploadAsset(input: {
  filename: string;
  mediaType: string;
  category: string;
  bytes: Uint8Array;
  idempotencyKey: string;
  signal?: AbortSignal;
}) {
  return storageClient().upload({ ...input, body: input.bytes });
}
