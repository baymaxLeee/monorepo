import { StorageClient } from "@backend/platform-node/storage";

import { getWorkerSettings } from "../../config/worker.js";
let cached: StorageClient | undefined;
export function storageClient() {
  const settings = getWorkerSettings();
  return (cached ??= new StorageClient(settings.storageRpcTarget, settings.internalApiToken, "tools"));
}
