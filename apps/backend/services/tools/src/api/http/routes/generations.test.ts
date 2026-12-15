import assert from "node:assert/strict";
import test from "node:test";

import { createApp } from "../../../bootstrap/worker-app.js";
import { markBootReady } from "../../../infrastructure/health/worker-readiness.js";
test("a public generation requires a trusted edge and workspace", async () => {
  markBootReady();
  for (const headers of [{}, { "X-Caller-Service": "gateway", "X-Internal-Token": "dev-gateway-internal-token" }]) {
    const result = await createApp().request("/generations", {
      method: "POST",
      headers: headers as Record<string, string>,
    });
    assert.equal(result.status, 401);
  }
});
