import assert from "node:assert/strict";
import test from "node:test";

import { getTaskType } from "./registry.js";

test("registry exposes only durable media operations", () => {
  const image = getTaskType("image-generation");
  const video = getTaskType("video-generation");

  assert.ok(image);
  assert.ok(video);
  assert.equal(getTaskType("knowledge-document-process"), undefined);
  assert.equal(getTaskType("canvas-archive"), undefined);
});

test("image generation validates a bounded durable batch", () => {
  const definition = getTaskType("image-generation");
  assert.ok(definition);

  const provider = {
    id: "provider",
    model: "image-model",
    actor: { userId: "u", workspaceId: "w", tenantId: "t" },
    providerKind: "image",
  };
  const valid = definition.inputSchema.safeParse({
    provider,
    prompts: ["first image", "second image"],
    size: "2048x2048",
    references: [],
    idempotencyKey: "tool-call",
  });
  assert.equal(valid.success, true);

  const oversized = definition.inputSchema.safeParse({
    provider,
    prompts: Array.from({ length: 7 }, (_, index) => `image ${index}`),
    size: "2048x2048",
    references: [],
    idempotencyKey: "tool-call",
  });
  assert.equal(oversized.success, false);

  assert.equal(
    definition.inputSchema.safeParse({ provider, prompts: ["image"], idempotencyKey: "tool-call" }).success,
    false,
  );
});

test("video generation validates a frozen provider capability without credentials or session state", () => {
  const definition = getTaskType("video-generation");
  assert.ok(definition);

  const input = {
    provider: {
      id: "video-provider",
      model: "video-model",
      actor: { userId: "u", workspaceId: "w", tenantId: "t" },
      providerKind: "video",
    },
    filename: "demo.mp4",
    prompt: "Create a short demo in a clean studio with a moving light.",
    references: [
      {
        assetId: "00000000-0000-4000-8000-000000000001",
        revisionId: "00000000-0000-4000-8000-000000000002",
        mediaType: "audio/mpeg",
      },
    ],
    ratio: "16:9",
    resolution: "720p",
    durationSeconds: 4,
    generateAudio: true,
    idempotencyKey: "tool-call",
  };
  const valid = definition.inputSchema.safeParse(input);
  assert.equal(valid.success, true);
  assert.equal("tenantId" in input, false);
  assert.equal("workspaceId" in input, false);
  assert.equal("userId" in input, false);

  const { ratio: _ratio, ...withoutRatio } = input;
  assert.equal(definition.inputSchema.safeParse(withoutRatio).success, false);
});
