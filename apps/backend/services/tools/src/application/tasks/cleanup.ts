import type { TaskStore, TaskWorkflows, TaskDefinitions } from "./ports.js";

export function createCleanup(store: TaskStore, workflows: TaskWorkflows, getTaskType: TaskDefinitions) {
  async function cleanupCancelledTask(id: string) {
    await store.withCleanupLock(id, async (row) => {
      if (row.workflowRunId) await workflows.cancel(row.workflowRunId);
      const definition = getTaskType(row.type);
      if (definition?.cancel && (row.workflowRunId || row.progress?.externalTaskIds?.length)) {
        const parsed = definition.inputSchema.parse(row.payload);
        await definition.cancel(parsed, row.progress ?? null, { taskId: row.id });
      }
    });
  }
  async function reconcileTaskCleanup() {
    const rows = await store.pendingCleanup();
    for (const row of rows) {
      try {
        await cleanupCancelledTask(row.id);
      } catch (error) {
        console.error("[tools-server] cancellation cleanup will retry", { taskId: row.id, error });
      }
    }
  }
  return { reconcileTaskCleanup, cleanupCancelledTask };
}
