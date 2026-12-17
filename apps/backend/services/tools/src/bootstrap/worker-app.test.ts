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

void test("drain joins admitted requests even when the listener is owned by the host", async () => {
  markBootReady();
  const app = createApp();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      entered.resolve();
      await resume.promise;
      controller.enqueue(new TextEncoder().encode("{}"));
      controller.close();
    },
  });
  const request = app.request(
    new Request("http://localhost/generations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Caller-Service": "gateway",
        "X-Auth-User-ID": "user",
        "X-Auth-Workspace-ID": "workspace",
        "X-Auth-Tenant-ID": "tenant",
        "X-Internal-Token": "dev-gateway-internal-token",
      },
      body,
      duplex: "half",
    } as RequestInit),
  );
  await entered.promise;
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  let drained = false;
  const drain = app.drainRequests().then(() => {
    drained = true;
  });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(drained, false);
  resume.resolve();
  assert.equal((await request).status, 400);
  await drain;
  assert.ok(drained);
});
