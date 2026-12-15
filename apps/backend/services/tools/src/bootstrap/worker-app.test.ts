import assert from "node:assert/strict";
import test from "node:test";

import { markBootReady } from "../infrastructure/health/worker-readiness.js";
import { createApp } from "./worker-app.js";

void test("worker request validation uses the canonical Hono handler error contract", async () => {
  markBootReady();
  const response = await createApp().request("/generations", {
    method: "POST",
    headers: {
      "Content-Type": "application/json ; charset=utf-8",
      "X-Caller-Service": "gateway",
      "X-Auth-User-ID": "user",
      "X-Auth-Workspace-ID": "workspace",
      "X-Auth-Tenant-ID": "tenant",
      "X-Internal-Token": "dev-gateway-internal-token",
    },
    body: JSON.stringify({ owner_service: "gateway" }),
  });

  assert.equal(response.status, 400);
  const body = (await response.json()) as { error?: string; issues?: Array<{ slot?: string }> };
  assert.equal(body.error, "Validation failed");
  assert.deepEqual(
    body.issues?.map((failure) => failure.slot),
    ["json"],
  );
});
