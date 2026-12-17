import { shutdownOpenTelemetry } from "@backend/platform-node/foundation";
import { getWorld } from "workflow/runtime";

import { createTaskService } from "../application/tasks/service.js";
import { getWorkerSettings } from "../config/worker.js";
import {
  markBootFailed,
  markBootReady,
  markBootStopping,
  markWorkflowWorldStarted,
} from "../infrastructure/health/worker-readiness.js";
import { logger } from "../infrastructure/observability/worker-logger.js";
import { closeSql, getSql } from "../infrastructure/persistence/index.js";
import { taskStore } from "../infrastructure/persistence/task-store.js";
import { taskWorkflow } from "../infrastructure/workflow/runs.js";
import { getTaskType } from "./registry.js";

export const generationTasks = createTaskService(taskStore, taskWorkflow, getTaskType);

function recoveryLoop(run: () => Promise<void>) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<void> | undefined;
  return {
    async start() {
      await run();
      if (workerStopping) return;
      timer = setInterval(() => {
        if (pending) return;
        pending = run()
          .catch((error) => logger.error({ err: error }, "task recovery failed"))
          .finally(() => {
            pending = undefined;
          });
      }, 5000);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}
const admissions = recoveryLoop(generationTasks.reconcilePendingTasks);
const cleanups = recoveryLoop(generationTasks.reconcileTaskCleanup);

let workerBootstrap: Promise<void> | undefined;
let workerStopping = false;

async function runWorkerBootstrap(): Promise<void> {
  try {
    const settings = getWorkerSettings();
    await getSql()`SELECT 1`;
    if (settings.workflowTargetWorld) {
      await (await getWorld()).start?.();
      markWorkflowWorldStarted();
    }
    await admissions.start();
    await cleanups.start();
    if (!workerStopping) markBootReady();
    logger.info("tools service bootstrap complete");
  } catch (error) {
    if (!workerStopping) markBootFailed(error);
    logger.error({ err: error }, "tools service bootstrap failed");
    throw error;
  }
}

export function bootstrapWorker(): Promise<void> {
  workerBootstrap ??= runWorkerBootstrap();
  return workerBootstrap;
}

export interface WorkerShutdownDependencies {
  markStopping(): void;
  stopRecoveries(): Promise<void>;
  closeWorld(): Promise<void>;
  closeHttp(): Promise<void>;
  closeDatabase(): Promise<void>;
  closeTelemetry(): Promise<void>;
}

export function createWorkerShutdown(dependencies: WorkerShutdownDependencies): () => Promise<void> {
  let shutdown: Promise<void> | undefined;
  return () =>
    (shutdown ??= (async () => {
      dependencies.markStopping();
      let firstError: unknown;
      try {
        await dependencies.stopRecoveries();
      } catch (error) {
        firstError = error;
      }
      try {
        await dependencies.closeWorld();
      } catch (error) {
        firstError ??= error;
      }
      try {
        await dependencies.closeHttp();
      } catch (error) {
        firstError ??= error;
      }
      const trailing = await Promise.allSettled([dependencies.closeDatabase(), dependencies.closeTelemetry()]);
      firstError ??= trailing.find((result) => result.status === "rejected")?.reason;
      if (firstError) throw firstError;
    })());
}

async function stopWorkerRecoveries(): Promise<void> {
  await workerBootstrap?.catch(() => undefined);
  await Promise.all([admissions.stop(), cleanups.stop()]);
}

export function workerShutdown(closeHttp: () => Promise<void>): () => Promise<void> {
  const settings = getWorkerSettings();
  return createWorkerShutdown({
    markStopping: () => {
      workerStopping = true;
      markBootStopping();
    },
    stopRecoveries: stopWorkerRecoveries,
    closeWorld: async () => {
      if (settings.workflowTargetWorld) await (await getWorld()).close?.();
    },
    closeHttp,
    closeDatabase: closeSql,
    closeTelemetry: shutdownOpenTelemetry,
  });
}
