import { and, eq, inArray, isNull } from "drizzle-orm";

import type { TaskStore, TaskCleanup } from "../../application/tasks/service.js";
import { getDb, getSql } from "./index.js";
import { tasks } from "./task-schema.js";

const active = () => inArray(tasks.status, ["queued", "running"]);
const unclaimed = (id: string) => and(eq(tasks.id, id), isNull(tasks.workflowRunId), active());

export const taskStore: TaskStore = {
  async insert(input) {
    const now = new Date();
    const [row] = await getDb()
      .insert(tasks)
      .values({ ...input, createdAt: now, updatedAt: now, finishedAt: input.status === "cancelled" ? now : null })
      .onConflictDoNothing({ target: [tasks.ownerService, tasks.ownerRef] })
      .returning({ id: tasks.id });
    return row;
  },
  async findByOwner(service, ref) {
    const [row] = await getDb()
      .select()
      .from(tasks)
      .where(and(eq(tasks.ownerService, service), eq(tasks.ownerRef, ref)));
    return row;
  },
  async findById(id) {
    const [row] = await getDb().select().from(tasks).where(eq(tasks.id, id));
    return row;
  },
  async pending() {
    return getDb().select().from(tasks).where(active());
  },
  async rejectUnclaimed(id, error) {
    const now = new Date();
    await getDb().update(tasks).set({ status: "failed", error, updatedAt: now, finishedAt: now }).where(unclaimed(id));
  },
  async link(id, workflowRunId) {
    const [linked] = await getDb()
      .update(tasks)
      .set({ workflowRunId, status: "running", error: null, updatedAt: new Date() })
      .where(unclaimed(id))
      .returning({ id: tasks.id });
    return !!linked;
  },
  async finish(id, outcome) {
    const now = new Date();
    await getDb()
      .update(tasks)
      .set({ ...outcome, cleanupPending: outcome.status !== "completed", updatedAt: now, finishedAt: now })
      .where(and(eq(tasks.id, id), active()));
  },
  async pendingCleanup() {
    return getDb().select({ id: tasks.id }).from(tasks).where(eq(tasks.cleanupPending, true));
  },
  async cleanup(id, release) {
    const lockKey = BigInt.asIntN(64, BigInt(`0x${id.slice(0, 16)}`)).toString();
    const connection = await getSql().reserve();
    try {
      const [lock] = await connection.unsafe<{ locked: boolean }[]>(
        "SELECT pg_try_advisory_lock($1::bigint) AS locked",
        [lockKey],
      );
      if (!lock?.locked) return;
      try {
        // Use the reserved connection for both queries. Parallel cancellations must
        // never need a second pool slot while holding a session advisory lock.
        const [row] = await connection<(TaskCleanup & { version: string })[]>`
          SELECT id, type, payload, progress, workflow_run_id AS "workflowRunId", xmin::text AS version
          FROM tasks WHERE id = ${id} AND cleanup_pending AND status IN ('failed','cancelled')
        `;
        if (!row) return;
        await release(row);
        // A provider ID may arrive during cancellation, even within the same millisecond.
        await connection`UPDATE tasks SET cleanup_pending = false WHERE id=${id} AND xmin::text=${row.version}`;
      } finally {
        await connection.unsafe("SELECT pg_advisory_unlock($1::bigint)", [lockKey]);
      }
    } finally {
      connection.release();
    }
  },
};
