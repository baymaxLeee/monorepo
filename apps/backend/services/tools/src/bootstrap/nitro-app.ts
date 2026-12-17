import "@workflow/world-postgres";
import "@workflow/world-postgres/cli";
import { configureOpenTelemetry } from "@backend/platform-node/foundation";

import { prepareWorkerEnvironment } from "../config/worker.js";
import { logger } from "../infrastructure/observability/worker-logger.js";
import { createApp } from "./worker-app.js";
import { bootstrapWorker, workerShutdown } from "./worker-runtime.js";

configureOpenTelemetry("tools-server");
prepareWorkerEnvironment();

const app = createApp();
void bootstrapWorker().catch(() => undefined);

if (process.env.TOOLS_HTTP_OWNER === "nitro") {
  // Nitro owns the listener and drains active requests on the same signal. This
  // handler owns World, recovery-loop, database and telemetry shutdown.
  const shutdown = workerShutdown(async () => {});
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown().catch((error) => {
        process.exitCode = 1;
        logger.error({ err: error, signal }, "tools service shutdown failed");
      });
    });
  }
}
export default app;
