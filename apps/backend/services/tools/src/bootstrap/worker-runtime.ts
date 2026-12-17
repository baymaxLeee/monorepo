import { shutdownOpenTelemetry } from "@backend/platform-node/foundation";
import { periodic, shutdownOnce, stopTogether, type Stop } from "@backend/platform-node/lifecycle";
import { getWorld } from "workflow/runtime";

import { getWorkerSettings } from "../config/worker.js";
import {
  markBootFailed,
  markBootReady,
  markBootStopping,
  markWorkflowWorldStarted,
} from "../infrastructure/health/worker-readiness.js";
import { logger } from "../infrastructure/observability/worker-logger.js";
import { closeSql, getSql } from "../infrastructure/persistence/index.js";
import { mediaTasks } from "./tasks.js";

export interface WorkerShutdownDependencies {
  markStopping(): void;
  stopRecoveries(): Promise<void>;
  closeWorld(): Promise<void>;
  closeHttp(): Promise<void>;
  closeDatabase(): Promise<void>;
  closeTelemetry(): Promise<void>;
}

export function createWorkerShutdown(dependencies: WorkerShutdownDependencies): () => Promise<void> {
  return shutdownOnce(
    dependencies.markStopping,
    dependencies.stopRecoveries,
    dependencies.closeWorld,
    dependencies.closeHttp,
    dependencies.closeDatabase,
    dependencies.closeTelemetry,
  );
}

export function startWorker(drainRequests: Stop, closeHttp: Stop) {
  const { workflowTargetWorld } = getWorkerSettings();
  const stops: Stop[] = [];
  let stopping = false;
  let world: Awaited<ReturnType<typeof getWorld>> | undefined;
  async function start() {
    await getSql()`SELECT 1`;
    if (stopping) return;
    if (workflowTargetWorld) {
      world = await getWorld();
      await world.start?.();
      markWorkflowWorldStarted();
    }
    if (stopping) return;
    await mediaTasks.reconcilePendingTasks();
    if (stopping) return;
    await mediaTasks.reconcileTaskCleanup();
    if (stopping) return;
    stops.push(
      periodic(5000, mediaTasks.reconcilePendingTasks, (err) => logger.error({ err }, "pending task recovery failed")),
      periodic(5000, mediaTasks.reconcileTaskCleanup, (err) => logger.error({ err }, "cleanup recovery failed")),
    );
    markBootReady();
    logger.info("tools service bootstrap complete");
  }
  const boot = start();
  const shutdown = createWorkerShutdown({
    markStopping: () => {
      stopping = true;
      markBootStopping();
    },
    stopRecoveries: async () => {
      await boot.catch(() => undefined);
      try {
        await stopTogether([...stops, drainRequests]);
      } finally {
        await mediaTasks.stopWatching();
      }
    },
    closeWorld: async () => {
      await world?.close?.();
    },
    closeHttp,
    closeDatabase: closeSql,
    closeTelemetry: shutdownOpenTelemetry,
  });
  const fail = (err: unknown) => {
    process.exitCode = 1;
    logger.error({ err }, "tools service shutdown failed");
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown().catch(fail);
    });
  }
  void boot
    .catch(async (err) => {
      markBootFailed(err);
      process.exitCode = 1;
      logger.error({ err }, "tools service bootstrap failed");
      await shutdown();
    })
    .catch(fail);
}
