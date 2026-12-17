import { once } from "node:events";

import { configureOpenTelemetry, shutdownOpenTelemetry } from "@backend/platform-node/foundation";
import { closeServer, shutdownOnce, stopTogether, type Stop } from "@backend/platform-node/lifecycle";
import { serve } from "@hono/node-server";

import { getServerSettings } from "../config/server.js";
import { markBootFailed, markBootReady, markBootStopping } from "../infrastructure/health/readiness.js";
import { logger } from "../infrastructure/observability/logger.js";
import { closeSql } from "../infrastructure/persistence/index.js";
import { listenModelRunSettings } from "../infrastructure/persistence/settings-listener.js";
import { closeRedisClient } from "../infrastructure/redis/index.js";
import { runs } from "./runs.js";
import { createApp } from "./server-app.js";
import { startRecoveries } from "./server-runtime.js";
import { createTurnHost } from "./turn-host.js";

export async function run() {
  const { port } = getServerSettings();
  configureOpenTelemetry("runtime");
  const turnHost = createTurnHost();
  const abort = new AbortController();
  const app = createApp({ turnHost, drain: abort.signal });
  let listener: Awaited<ReturnType<typeof listenModelRunSettings>> | undefined;
  let stops: Stop[] = [];
  const server = serve({ fetch: app.fetch, port });
  const boot = async () => {
    await once(server, "listening");
    logger.info({ port }, "listening");
    listener = await listenModelRunSettings();
    if (abort.signal.aborted) return;
    stops = await startRecoveries(turnHost, abort.signal);
    if (!abort.signal.aborted) markBootReady();
  };
  const started = boot();
  const shutdown = shutdownOnce(
    () => {
      abort.abort();
      markBootStopping();
    },
    async () => {
      await started.catch(() => undefined);
      if (server.listening) stops.push(() => closeServer(server));
      await stopTogether(stops);
    },
    () => runs.closeSessionRunners(turnHost),
    async () => {
      await listener?.unlisten();
    },
    closeRedisClient,
    closeSql,
    shutdownOpenTelemetry,
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown().then(
        () => process.exit(0),
        (err) => {
          logger.error({ err, signal }, "runtime server shutdown failed");
          process.exit(1);
        },
      );
    });
  }
  try {
    await started;
  } catch (error) {
    markBootFailed(error);
    logger.error({ err: error }, "runtime server bootstrap failed");
    await shutdown();
    throw error;
  }
}
