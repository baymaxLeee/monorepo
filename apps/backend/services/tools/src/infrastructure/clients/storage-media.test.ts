import assert from "node:assert/strict";
import test from "node:test";

import { StorageClient } from "@backend/platform-node/storage";

import { parseWorkerSettings } from "../../config/worker.js";
import { providerReferenceUrl } from "./storage-media.js";

test("a reference image reaches the provider as the requested Storage JPEG variant", async (t) => {
  const reference = { assetId: "asset", revisionId: "revision", maxDim: 1536, signal: new AbortController().signal };
  t.mock.method(StorageClient.prototype, "content", async (input: Parameters<StorageClient["content"]>[0]) => {
    assert.equal(input.assetId, reference.assetId);
    assert.equal(input.revisionId, reference.revisionId);
    assert.equal(input.maxDim, reference.maxDim);
    return new Response(Uint8Array.of(255, 216, 255)).body!;
  });
  t.mock.method(StorageClient.prototype, "mintDelivery", async () => ({
    url: "/api/storage-server/media/asset/revisions/revision/content?signature=test",
  }));
  assert.equal(await providerReferenceUrl(reference, parseWorkerSettings({})), "data:image/jpeg;base64,/9j/");
});

test("a public gateway delivers signed revisions to external providers", async (t) => {
  const reference = { assetId: "asset", revisionId: "revision", signal: new AbortController().signal };
  const path = "/api/storage-server/media/asset/revisions/revision/content?expires=123&signature=test";
  t.mock.method(StorageClient.prototype, "mintDelivery", async () => ({ url: path }));
  const settings = parseWorkerSettings({ PUBLIC_GATEWAY_URL: "https://media.example.com" });
  assert.equal(await providerReferenceUrl(reference, settings), settings.publicGatewayOrigin + path);
  await assert.rejects(providerReferenceUrl(reference, parseWorkerSettings({})), /PUBLIC_GATEWAY_URL/);
});
