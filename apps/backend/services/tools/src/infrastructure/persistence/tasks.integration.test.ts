import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { closeSql, getSql } from "./index.js";
import { taskStore } from "./tasks.js";

test(
  "only the linked workflow can settle and a cancelled task cannot be overwritten",
  { skip: process.env.TOOLS_POSTGRES_INTEGRATION !== "1" },
  async (t) => {
    const sql = getSql();
    const id = randomBytes(16).toString("hex");
    const run = "run-" + id;
    t.after(async () => {
      try {
        await sql`DELETE FROM tasks WHERE id=${id}`;
      } finally {
        await closeSql();
      }
    });
    const input = {
      id,
      ownerService: "tools",
      type: "image-generation",
      ownerRef: id,
      status: "queued" as const,
      payload: {},
    };
    assert.ok(await taskStore.admit(input));
    assert.equal(await taskStore.admit({ ...input, id: randomBytes(16).toString("hex") }), undefined);
    assert.ok(await taskStore.link(id, run));
    assert.equal(await taskStore.link(id, "other"), false);
    await taskStore.finish(id, "other", { status: "completed", result: "stale" });
    assert.equal((await taskStore.findById(id))?.status, "running");
    await taskStore.cancel(id);
    await taskStore.finish(id, run, { status: "completed", result: "late" });
    assert.equal((await taskStore.findById(id))?.status, "cancelled");
    await assert.rejects(
      taskStore.withCleanupLock(id, async () => {
        throw new Error("retry cleanup");
      }),
      /retry cleanup/,
    );
    assert.equal((await taskStore.findById(id))?.cleanupPending, true);
    let cleanups = 0;
    await taskStore.withCleanupLock(id, async () => {
      cleanups++;
    });
    assert.equal(cleanups, 1);
    assert.equal((await taskStore.findById(id))?.cleanupPending, false);
  },
);
