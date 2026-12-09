import assert from "node:assert/strict";
import test from "node:test";

import { markBootReady } from "../infrastructure/health/worker-readiness.js";
import { createApp } from "./worker-app.js";

void test("worker request validation uses the canonical Hono handler error contract", async () => {
  markBootReady();
  const response = await createApp().request("/tasks", {
    method: "POST",
    headers: {
      "Content-Type": "application/json ; charset=utf-8",
      "X-Caller-Service": "runtime",
      "X-Internal-Token": "dev-runtime-internal-token",
    },
    body: JSON.stringify({ owner_service: "runtime" }),
  });

  assert.equal(response.status, 400);
  const body = (await response.json()) as { error?: string; issues?: Array<{ slot?: string }> };
  assert.equal(body.error, "Validation failed");
  assert.deepEqual(
    body.issues?.map((failure) => failure.slot),
    ["json"],
  );
});
