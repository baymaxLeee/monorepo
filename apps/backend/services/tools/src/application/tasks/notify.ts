import { eq } from "drizzle-orm";

import { getDb } from "../../infrastructure/persistence/index.js";
import { tasks } from "../../infrastructure/persistence/task-schema.js";
import type { TaskProgress } from "./types.js";

export function reportTaskProgress(workflowRunId: string, progress: TaskProgress): Promise<void> {
  return updateTaskProgress(workflowRunId, (previous) => ({ ...previous, ...progress }));
}

export async function recordExternalTask(workflowRunId: string, externalTaskId: string): Promise<void> {
  await updateTaskProgress(workflowRunId, (progress) => ({
    ...progress,
    externalTaskIds: [...new Set([...(progress.externalTaskIds ?? []), externalTaskId])],
  }));
}

export async function isTaskCancelled(workflowRunId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ status: tasks.status })
    .from(tasks)
    .where(eq(tasks.workflowRunId, workflowRunId));
  return row?.status === "cancelled";
}

async function updateTaskProgress(
  workflowRunId: string,
  update: (progress: TaskProgress) => TaskProgress,
): Promise<void> {
  const db = getDb();
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(tasks).where(eq(tasks.workflowRunId, workflowRunId)).for("update");
    if (!row) {
      return;
    }
    await tx
      .update(tasks)
      .set({
        progress: update(row.progress ?? { done: 0, total: 0 }),
        cleanupPending: row.status === "cancelled" || row.status === "failed" || row.cleanupPending,
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, row.id));
  });
}
