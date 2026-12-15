import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";

import { AssetServiceClient, type UploadRequest, type UploadResponse } from "@backend/inner-api/gen/storage/v1/storage";

import { StorageClient } from "./storage.js";

test("storage uploads bound each RPC message independently of the source chunk size", async (t) => {
  const source = Buffer.alloc(6_106_418);
  for (let i = 0; i < source.length; i++) source[i] = i % 251;
  const chunks: Uint8Array[] = [];
  t.mock.method(
    AssetServiceClient.prototype,
    "upload",
    (_metadata: unknown, _options: unknown, callback: (err: null, value: Partial<UploadResponse>) => void) =>
      new Writable({
        objectMode: true,
        write(message: UploadRequest, _encoding, done) {
          if (message.value?.$case === "chunk") chunks.push(message.value.chunk);
          done();
        },
        final(done) {
          callback(null, {
            result: {
              assetId: "asset",
              revisionId: "revision",
              mediaType: "image/png",
              filename: "ref.png",
              sizeBytes: source.length,
              sha256: "",
            },
          });
          done();
        },
      }),
  );
  const client = new StorageClient("localhost:1", "test", "runtime");
  for (const body of [source, new Blob([source]), new Blob([source]).stream()]) {
    chunks.length = 0;
    await client.upload({
      body,
      filename: "ref.png",
      mediaType: "image/png",
      category: "test",
      idempotencyKey: "test",
    });
    assert.ok(chunks.every((chunk) => chunk.length <= 64 * 1024));
    assert.ok(source.equals(Buffer.concat(chunks)));
  }
});
