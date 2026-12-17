import { getRun, start } from "workflow/api";
import { WorkflowRunCancelledError } from "workflow/errors";

import type { TaskWorkflows } from "../../application/tasks/ports.js";

export const taskWorkflows: TaskWorkflows = {
  async start(workflow, payload, id) {
    return start(workflow, [payload, id], { attributes: { generationTaskId: id } });
  },
  async outcome(id, signal) {
    if (signal.aborted) return;
    const stopped = Promise.withResolvers<void>();
    const stop = () => stopped.resolve();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const result = await Promise.race([getRun(id).returnValue, stopped.promise]);
      if (!signal.aborted) return { status: "completed", result };
    } catch (error) {
      return WorkflowRunCancelledError.is(error) ? { status: "cancelled" } : { status: "failed", error };
    } finally {
      signal.removeEventListener("abort", stop);
    }
  },
  async cancel(id) {
    const run = getRun(id);
    const status = await run.status;
    if (status !== "completed" && status !== "failed" && status !== "cancelled") await run.cancel();
  },
};
