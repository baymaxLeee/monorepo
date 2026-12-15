import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";

import { createTask } from "../../../application/tasks/service.js";
import { createApp } from "../../../bootstrap/worker-app.js";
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
    const scoped = (user: string) =>
      createHash("sha256")
        .update(JSON.stringify(["gateway", actor(user), ownerRef]))
        .digest("hex");
    const sql = getSql();
    const keys = ["one", "two"].map(scoped);
    t.after(async () => {
      try {
        await sql`DELETE FROM tasks WHERE owner_ref IN ${sql(keys)}`;
      } finally {
        await closeSql();
      }
    });
    async function cancel(user: string) {
      const response = await app.request("/generations/cancel", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Caller-Service": "gateway",
          "X-Internal-Token": getWorkerSettings().internalServiceTokens.gateway,
          "X-Auth-User-ID": user,
          "X-Auth-Workspace-ID": "workspace",
          "X-Auth-Tenant-ID": "tenant",
        },
        body: JSON.stringify({ tool: "generate_images", ownerRef }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: "cancelled" });
    }
    await Promise.all([cancel("one"), cancel("one"), cancel("two")]);
    const task = await createTask({
      type: "image-generation",
      ownerService: "tools",
      ownerRef: scoped("one"),
      payload: {
        provider: { actor: actor("one"), id: "p", model: "test", providerKind: "image" },
        prompts: ["sunset"],
        size: "2048x2048",
        references: [],
        idempotencyKey: ownerRef,
      },
    });
    assert.equal(task.status, "cancelled");
    const rows = await sql`SELECT status,workflow_run_id FROM tasks WHERE owner_ref IN ${sql(keys)}`;
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.status === "cancelled" && row.workflow_run_id === null));
  },
);
