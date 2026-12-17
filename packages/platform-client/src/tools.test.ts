import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { submitMedia, cancelMedia } from "./tools.js";

test("media routes are relative to Tools and preserve their operation across the upload, submit and cancellation", async () => {
  const identity = { tool: "generate_images" as const, ownerRef: "a".repeat(64) };
  const routes: string[] = [];
  const uploadId = randomUUID();
  const send = async (path: string, init: RequestInit) => {
    routes.push(path);
    assert.equal(init.method, "POST");
    const body = JSON.parse(String(init.body));
    assert.equal(body.ownerRef, identity.ownerRef);
    if (routes.length === 2) assert.equal(body.references[0].uploadId, uploadId);
    if (path.endsWith("/cancel")) return Response.json({ status: "cancelled" });
    return Response.json({ uploadId, uploadUrl: "/signed", completed: true });
  };
  await submitMedia(
    send,
    {
      ...identity,
      input: { prompts: ["test"], resolution: "1K", aspect_ratio: "1:1", reference_paths: ["photo"] },
      references: [{ filename: "photo", path: "photo", mediaType: "image/png", sizeBytes: 1, sha256: "b".repeat(64) }],
    },
    new AbortController().signal,
    async () => assert.fail("already uploaded"),
  );
  await cancelMedia(send, identity);
  assert.deepEqual(routes, ["/generations/references", "/generations", "/generations/cancel"]);
});

test("cancellation distinguishes a finished job and rejects an unconfirmed outcome", async () => {
  const id = { tool: "generate_images" as const, ownerRef: "a".repeat(64) };
  assert.equal(await cancelMedia(async () => Response.json({ status: "completed" }), id), "completed");
  await assert.rejects(cancelMedia(async () => Response.json({ status: "running" }), id));
});
