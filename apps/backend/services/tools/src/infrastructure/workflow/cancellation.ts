import { periodic } from "@backend/platform-node/lifecycle";

import { isTaskCancelled } from "./notify.js";

export function observeTaskCancellation(workflowRunId: string): { signal: AbortSignal; dispose: () => Promise<void> } {
  const controller = new AbortController();
  const dispose = periodic(
    250,
    async () => {
      if (!controller.signal.aborted && (await isTaskCancelled(workflowRunId)))
        controller.abort(new DOMException("task cancelled", "AbortError"));
    },
    (error) => console.error("[tools-server] cancellation status check failed", { workflowRunId, error }),
    true,
  );
  return { signal: controller.signal, dispose };
}
