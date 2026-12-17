import type { TaskLookup, TaskStore, TaskWorkflow } from "./service.js";

export function createCleanup(store: TaskStore, workflow: TaskWorkflow, getTaskType: TaskLookup) {
  async function cleanupCancelledTask(id: string) {
    await store.cleanup(id, async (row) => {
      if (row.workflowRunId) await workflow.cancelActive(row.workflowRunId);
      const definition = getTaskType(row.type);
      if (definition?.cancel && (row.workflowRunId || row.progress?.externalTaskIds?.length)) {
        const parsed = definition.inputSchema.parse(row.payload);
        await definition.cancel(parsed, row.progress ?? null, { taskId: row.id });
      }
    });
  }
  async function reconcileTaskCleanup() {
    const rows = await store.pendingCleanup();
    // Each cleanup reserves a connection for its advisory lock.
    for (const row of rows) {
      try {
        await cleanupCancelledTask(row.id);
      } catch (error) {
        console.error("[tools-server] cancellation cleanup will retry", { taskId: row.id, error });
      }
    }
  }
  return { cleanupCancelledTask, reconcileTaskCleanup };
}
