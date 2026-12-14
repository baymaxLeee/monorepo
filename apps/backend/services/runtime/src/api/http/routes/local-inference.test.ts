import assert from "node:assert/strict";
import test from "node:test";

import { inferenceRequestMaxBytes } from "../../../application/inference/generated/inference.js";
import { createApp } from "../../../bootstrap/server-app.js";
import { markBootReady } from "../../../infrastructure/health/readiness.js";

const workloadHeaders = {
  "Content-Type": "application/json",
  "X-Caller-Service": "chat",
  "X-Internal-Token": "dev-chat-internal-token",
};

const provider = {
  id: "provider-1",
  model: "model-1",
  baseUrl: "https://provider.example/v1",
  accessToken: "sk-test-provider-capability-must-not-leak-7f31",
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  supportsImageInput: true,
  providerKind: "chat",
};

test("local inference consumes an upper-host provider capability without exposing its secret", async () => {
  markBootReady();
  const response = await createApp().request("/local-inference/config", {
    method: "POST",
    headers: workloadHeaders,
    body: JSON.stringify({ provider, reasoningEffort: "medium" }),
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const config = (await response.json()) as {
    providerId: string;
    model: string;
    reasoningEffort: string;
  };
  assert.equal(config.providerId, provider.id);
  assert.equal(config.model, provider.model);
  assert.equal(config.reasoningEffort, "medium");
  assert.equal(JSON.stringify(config).includes(provider.accessToken), false);
  assert.equal(JSON.stringify(config).includes(provider.baseUrl), false);
});

test("Runtime no longer exposes product plugin resolution", async () => {
  markBootReady();
  const response = await createApp().request("/local-inference/plugins/resolve", {
    method: "POST",
    headers: workloadHeaders,
    body: JSON.stringify({ activations: [] }),
  });
  assert.equal(response.status, 404);
});

test("local media rejects reference bytes that do not match the requested handles before provider execution", async () => {
  markBootReady();
  const response = await createApp().request("/local-inference/media", {
    method: "POST",
    headers: workloadHeaders,
    body: JSON.stringify({
      media: { providers: [] },
      request: {
        tool: "generate_images",
        ownerRef: "a".repeat(64),
        input: {
          prompts: ["edit the image"],
          resolution: "2K",
          aspect_ratio: "1:1",
          reference_paths: ["reference.png"],
        },
        references: [],
      },
    }),
  });
  assert.equal(response.status, 400);
});

test("local media reference preparation rejects incomplete content identity", async () => {
  markBootReady();
  const response = await createApp().request("/local-inference/media/references", {
    method: "POST",
    headers: workloadHeaders,
    body: JSON.stringify({
      ownerRef: "b".repeat(64),
      index: 0,
      path: "reference.wav",
      filename: "reference.wav",
      mediaType: "audio/wav",
      sizeBytes: 4,
      sha256: "not-a-content-hash",
    }),
  });
  assert.equal(response.status, 400);
});

test("local media cancellation rejects an unstable owner identity", async () => {
  markBootReady();
  const response = await createApp().request("/local-inference/media/cancel", {
    method: "POST",
    headers: workloadHeaders,
    body: JSON.stringify({ tool: "generate_video", ownerRef: "not-a-stable-owner-ref" }),
  });
  assert.equal(response.status, 400);
});

test("an attachment-bearing review crosses the ordinary JSON limit only on the inference stream", async () => {
  markBootReady();
  const app = createApp();
  // Reject the model binding after validating the entire body, before any provider I/O.
  const request = {
    requestId: crypto.randomUUID(),
    providerId: provider.id,
    reasoningEffort: "medium",
    model: "unauthorized",
    options: {
      maxOutputTokens: 512,
      prompt: [
        {
          role: "user",
          content: [
            ...[208891, 221435, 514393].map((size) => ({
              type: "file",
              mediaType: "image/png",
              data: { type: "data", data: Buffer.alloc(size).toString("base64") },
            })),
            { type: "text", text: "历史".repeat(150000) },
          ],
        },
      ],
    },
  };
  const body = JSON.stringify({ provider, request });
  assert.ok(Buffer.byteLength(body) > 2 * 1024 * 1024);
  for (const [route, expected] of [
    ["config", 413],
    ["stream", 403],
  ] as const) {
    const response = await app.request("/local-inference/" + route, { method: "POST", headers: workloadHeaders, body });
    assert.equal(response.status, expected, route);
  }
});

test("the inference envelope is bounded in bytes with and without Content-Length", async () => {
  markBootReady();
  const app = createApp();
  for (const knownLength of [true, false]) {
    for (const extra of [0, 1]) {
      const body = '{"request":"界"}'.padEnd(inferenceRequestMaxBytes - 2 + extra);
      const headers = new Headers(workloadHeaders);
      if (knownLength) headers.set("Content-Length", String(Buffer.byteLength(body)));
      const response = await app.request("/local-inference/stream", { method: "POST", headers, body });
      // A body within budget reaches schema validation.
      assert.equal(response.status, extra ? 413 : 400);
    }
  }
});
