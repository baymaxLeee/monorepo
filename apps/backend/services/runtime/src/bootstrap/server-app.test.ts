import assert from "node:assert/strict";
import test from "node:test";

import { defineHandler } from "hono/handler";
import type { Logger } from "pino";

import { markBootReady } from "../infrastructure/health/readiness.js";
import { createApp } from "./server-app.js";

void test("unexpected request failures keep the client response generic and log the original error", async () => {
  markBootReady();
  const errors: Array<{ bindings: Record<string, unknown>; message: string }> = [];
  const logger = {
    info() {},
    error(bindings: Record<string, unknown>, message: string) {
      errors.push({ bindings, message });
    },
  } as unknown as Logger;
  const failure = new Error("database detail that must not reach the client");
  const app = createApp({ logger });
  app.get(
    "/_test/unhandled",
    defineHandler(() => {
      throw failure;
    }),
  );

  const response = await app.request("/_test/unhandled", {
    headers: {
      "X-Caller-Service": "chat",
      "X-Internal-Token": "dev-chat-internal-token",
    },
  });

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    code: "internal_error",
    message: "An unexpected server error occurred",
  });
  assert.match(response.headers.get("traceparent") ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.bindings.err, failure);
  assert.equal(errors[0]?.bindings.method, "GET");
  assert.equal(errors[0]?.bindings.path, "/_test/unhandled");
  assert.equal(errors[0]?.message, "unhandled runtime request error");
});

void test("request validation uses the canonical Hono handler error contract", async () => {
  markBootReady();
  const response = await createApp().request("/v1/sessions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json ; charset=utf-8",
      "X-Caller-Service": "chat",
      "X-Internal-Token": "dev-chat-internal-token",
    },
    body: JSON.stringify({ request_id: "request-1" }),
  });

  assert.equal(response.status, 400);
  const body = (await response.json()) as { error?: string; issues?: Array<{ slot?: string }> };
  assert.equal(body.error, "Validation failed");
  assert.deepEqual(
    body.issues?.map((failure) => failure.slot),
    ["json"],
  );
});

void test("malformed JSON remains a client error at the Hono handler boundary", async () => {
  markBootReady();
  const response = await createApp().request("/v1/sessions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Caller-Service": "chat",
      "X-Internal-Token": "dev-chat-internal-token",
    },
    body: "{",
  });

  assert.equal(response.status, 400);
  assert.equal(await response.text(), "Malformed JSON in request body");
});

void test("product credentials are distinct and session ownership applies to detail and streams", async () => {
  markBootReady();
  const app = createApp();
  for (const [caller, id] of [
    ["chat", "cv" + "a".repeat(30)],
    ["canvas", "b".repeat(32)],
  ] as const) {
    const headers = { "X-Caller-Service": caller, "X-Internal-Token": "dev-" + caller + "-internal-token" };
    for (const suffix of ["", "/stream", "/agents/stream"]) {
      const response = await app.request("/v1/sessions/" + id + suffix, { headers });
      assert.equal(response.status, 404);
      assert.equal(((await response.json()) as { message: string }).message, "session not found");
    }
  }
  const response = await app.request("/v1/sessions", {
    method: "POST",
    headers: { "X-Caller-Service": "canvas", "X-Internal-Token": "dev-chat-internal-token" },
  });
  assert.equal(response.status, 401);
});
