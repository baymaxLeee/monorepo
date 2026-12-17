import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";

import { CapabilityServiceClient } from "@backend/inner-api/gen/ai_gateway/v1/ai_gateway";

import { createApp } from "../../../bootstrap/worker-app.js";
import { generationTasks } from "../../../bootstrap/worker-runtime.js";
import { getWorkerSettings } from "../../../config/worker.js";
import { markBootReady } from "../../../infrastructure/health/worker-readiness.js";
import { getSql, closeSql } from "../../../infrastructure/persistence/index.js";

test("Tools rejects an unauthenticated operation and missing workspace before storage access", async () => {
  markBootReady();
  const app = createApp();
  for (const headers of [
    new Headers(),
    new Headers({
      "X-Caller-Service": "gateway",
      "X-Internal-Token": getWorkerSettings().internalServiceTokens.gateway,
      "X-Auth-User-ID": "u",
      "X-Auth-Tenant-ID": "t",
    }),
  ]) {
    const response = await app.request("/generations/cancel", { method: "POST", headers });
    assert.equal(response.status, 401);
  }
});

test(
  "concurrent cancellation reserves exactly one tombstone per actor and blocks later generation",
  { skip: process.env.TOOLS_POSTGRES_INTEGRATION !== "1" },
  async (t) => {
    markBootReady();
    const app = createApp();
    const ownerRef = randomBytes(32).toString("hex");
    const actor = (userId: string) => ({ userId, workspaceId: "workspace", tenantId: "tenant" });
    const scoped = (user: string, caller = "gateway") =>
      createHash("sha256")
        .update(JSON.stringify([caller, actor(user), ownerRef]))
        .digest("hex");
    const sql = getSql();
    const keys = [scoped("one"), scoped("two"), scoped("one", "runtime")];
    const grant = "test-runtime-grant";
    t.mock.method(
      CapabilityServiceClient.prototype,
      "resolveToolGrant",
      (
        input: { grant: string },
        _metadata: unknown,
        _options: unknown,
        callback: (error: null, value: ReturnType<typeof actor>) => void,
      ) => {
        assert.equal(input.grant, grant);
        callback(null, actor("one"));
      },
    );
    t.after(async () => {
      try {
        await sql`DELETE FROM tasks WHERE owner_ref IN ${sql(keys)}`;
      } finally {
        await closeSql();
      }
    });
    async function cancel(user: string, caller: "gateway" | "runtime" = "gateway") {
      const response = await app.request("/generations/cancel", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Caller-Service": caller,
          "X-Internal-Token": getWorkerSettings().internalServiceTokens[caller],
          ...(caller === "gateway"
            ? {
                "X-Auth-User-ID": user,
                "X-Auth-Workspace-ID": "workspace",
                "X-Auth-Tenant-ID": "tenant",
              }
            : { "X-Tool-Grant": grant }),
        },
        body: JSON.stringify({ tool: "generate_images", ownerRef }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: "cancelled" });
    }
    await Promise.all([cancel("one"), cancel("one"), cancel("two")]);
    const before = await sql`SELECT owner_ref FROM tasks WHERE owner_ref IN ${sql(keys)}`;
    assert.deepEqual(before.map((row) => row.owner_ref).sort(), keys.slice(0, 2).sort());
    await cancel("one", "runtime");
    for (const caller of ["gateway", "runtime"]) {
      const task = await generationTasks.createTask({
        type: "image-generation",
        ownerService: "tools",
        ownerRef: scoped("one", caller),
        payload: {
          provider: { actor: actor("one"), id: "p", model: "test", providerKind: "image" },
          prompts: ["sunset"],
          size: "2048x2048",
          references: [],
          idempotencyKey: ownerRef,
        },
      });
      assert.equal(task.status, "cancelled");
    }
    const rows = await sql`SELECT status,workflow_run_id FROM tasks WHERE owner_ref IN ${sql(keys)}`;
    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => row.status === "cancelled" && row.workflow_run_id === null));
  },
);
