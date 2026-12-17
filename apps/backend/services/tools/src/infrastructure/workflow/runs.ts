import { getRun, start } from "workflow/api";
import { WorkflowRunCancelledError } from "workflow/errors";

import type { TaskWorkflow } from "../../application/tasks/service.js";

export const taskWorkflow: TaskWorkflow = {
  async start(workflow, payload, id) {
    return start(workflow, [payload, id], { attributes: { generationTaskId: id } });
  },
  async result(runId) {
    return getRun(runId).returnValue;
  },
  isCancelled(error) {
    return WorkflowRunCancelledError.is(error);
  },
  async cancelActive(runId) {
    const run = getRun(runId);
    const status = await run.status;
    if (status !== "completed" && status !== "failed" && status !== "cancelled") await run.cancel();
  },
};
