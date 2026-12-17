import "@workflow/world-postgres";
import "@workflow/world-postgres/cli";
import { configureOpenTelemetry } from "@backend/platform-node/foundation";

import { prepareWorkerEnvironment } from "../config/worker.js";
import { createApp } from "./worker-app.js";
import { startWorker } from "./worker-runtime.js";

export function createWorkerApp() {
  prepareWorkerEnvironment();
  configureOpenTelemetry("tools-server");
  return createApp();
}

export function startNitroWorker() {
  const app = createWorkerApp();
  // Nitro owns the listener. Join admitted API requests before closing World.
  startWorker(app.drainRequests, async () => {});
  return app;
}
