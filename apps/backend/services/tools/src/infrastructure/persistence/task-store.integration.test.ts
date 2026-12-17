import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import type { TaskWorkflows } from "../../application/tasks/ports.js";
import { createTaskService } from "../../application/tasks/service.js";
import { getTaskType } from "../../bootstrap/registry.js";
import { closeSql, getSql } from "./index.js";
import { taskStore } from "./tasks.js";

test(
  "cleanup keeps late work due, releases a failed lock and can saturate the pool",
  {
    skip: process.env.TOOLS_POSTGRES_INTEGRATION !== "1",
    timeout: 10000,
  },
  async (t) => {
    const sql = getSql();
    const ids = Array.from({ length: 10 }, () => randomBytes(16).toString("hex"));
    t.after(async () => {
      try {
        await sql`DELETE FROM tasks WHERE id IN ${sql(ids)}`;
      } finally {
        await closeSql();
      }
    });
    for (const id of ids) {
      await taskStore.admit({
        id,
        type: "video-generation",
        status: "queued",
        ownerService: "test",
        ownerRef: id,
        payload: { id },
      });
      await taskStore.cancel(id);
    }
    const id = ids[0];
    await assert.rejects(
      taskStore.withCleanupLock(id, async () => {
        throw new Error("unavailable");
      }),
      /unavailable/,
    );
    await taskStore.withCleanupLock(id, async (row) => {
      assert.deepEqual(row.payload, { id });
      await sql`UPDATE tasks SET progress='{"done":1,"total":1,"externalTaskIds":["late"]}'::jsonb WHERE id=${id}`;
    });
    assert.equal((await taskStore.findById(id))?.cleanupPending, true);
    const cleaned: string[] = [];
    await Promise.all(
      ids.map((id) =>
        taskStore.withCleanupLock(id, async (row) => {
          cleaned.push(row.id);
        }),
      ),
    );
    assert.deepEqual(new Set(cleaned), new Set(ids));
    assert.equal((await taskStore.findById(id))?.cleanupPending, false);
  },
);

test(
  "two requests share one accepted workflow and a late result cannot overwrite cancellation",
  {
    skip: process.env.TOOLS_POSTGRES_INTEGRATION !== "1",
    timeout: 10000,
  },
  async (t) => {
    const sql = getSql();
    const ownerRef = randomBytes(32).toString("hex");
    const result = Promise.withResolvers<unknown>();
    const runId = randomBytes(16).toString("hex");
    const start = t.mock.fn(async () => ({ runId, cancel: async () => {} }));
    const cancelActive = t.mock.fn(async () => {});
    const workflow: TaskWorkflows = {
      start,
      cancel: cancelActive,
      outcome: async () => ({ status: "completed", result: await result.promise }),
    };
    const tasks = createTaskService(taskStore, workflow, getTaskType);
    t.after(async () => {
      result.resolve({});
      try {
        await sql`DELETE FROM tasks WHERE owner_ref=${ownerRef}`;
      } finally {
        await closeSql();
      }
    });
    const request = {
      type: "image-generation",
      ownerService: "tools",
      ownerRef,
      payload: {
        provider: {
          actor: { userId: "user", workspaceId: "w", tenantId: "t" },
          id: "p",
          model: "test",
          providerKind: "image",
        },
        prompts: ["sunset"],
        size: "2048x2048",
        references: [],
        idempotencyKey: ownerRef,
      },
    };
    const [a, b] = await Promise.all([tasks.createTask(request), tasks.createTask(request)]);
    assert.equal(a.id, b.id);
    assert.equal(start.mock.callCount(), 1);
    const wait = tasks.waitForTaskCompletion(a.id, runId);
    assert.equal((await tasks.cancelTaskByOwner("tools", ownerRef, request.type)).status, "cancelled");
    assert.equal(cancelActive.mock.callCount(), 1);
    result.resolve({ ok: true });
    await wait;
    const task = await taskStore.findById(a.id);
    assert.equal(task?.status, "cancelled");
    assert.equal(task?.cleanupPending, false);
    assert.equal(task?.result, null);
  },
);
