try {
  process.loadEnvFile();
} catch {}

import { configureOpenTelemetry, shutdownOpenTelemetry } from "@backend/platform-node/foundation";
import { serve } from "@hono/node-server";

import { ToolCatalog } from "../../application/agent/tools/catalog.js";
import { createApp } from "../../bootstrap/server-app.js";
import { bootstrapServer } from "../../bootstrap/server-runtime.js";
import { getServerSettings } from "../../config/server.js";
import { logger } from "../../infrastructure/observability/logger.js";
import { closeSql } from "../../infrastructure/persistence/index.js";
import { listenModelRunSettings } from "../../infrastructure/persistence/settings-listener.js";
import { closeRedisClient } from "../../infrastructure/redis/index.js";

configureOpenTelemetry("runtime");

const toolCatalog = new ToolCatalog();
const app = createApp({ toolCatalog });
const { port } = getServerSettings();

await listenModelRunSettings();
const server = serve({ fetch: app.fetch, port }, (info) => {
  logger.info({ port: info.port }, "listening");
});

const boot = bootstrapServer(toolCatalog).catch(() => undefined);

let shutdown: Promise<void> | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    shutdown ??= (async () => {
      let firstError: unknown;
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      } catch (error) {
        firstError = error;
      }
      const stopSessions = await boot;
      await stopSessions?.();
      const trailing = await Promise.allSettled([closeSql(), closeRedisClient(), shutdownOpenTelemetry()]);
      firstError ??= trailing.find((result) => result.status === "rejected")?.reason;
      if (firstError) throw firstError;
    })();
    void shutdown.then(
      () => process.exit(0),
      (error) => {
        logger.error({ err: error, signal }, "runtime server shutdown failed");
        process.exit(1);
      },
    );
  });
}
