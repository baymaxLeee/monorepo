import { once } from "node:events";

import { createLogger } from "@backend/platform-node/foundation";
import { closeServer, periodic, shutdownOnce } from "@backend/platform-node/lifecycle";
import { serve } from "@hono/node-server";

import { getSandboxSettings } from "../config/sandbox.js";
import { Engine } from "../sandbox/engine.js";
import { createApp } from "./sandbox-app.js";

export async function run() {
  const config = getSandboxSettings();
  const engine = new Engine(config);
  const logger = createLogger({ service: "runtime-sandbox" });
  const server = serve({ fetch: createApp(config, engine).fetch, port: config.port });
  await once(server, "listening");
  const stopReaper = periodic(
    30_000,
    async () => {
      await engine.reap();
    },
    (err) => logger.error({ err }, "sandbox cleanup failed"),
    true,
  );
  const shutdown = shutdownOnce(() => closeServer(server), stopReaper);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown().catch((err) => {
        logger.error({ err, signal }, "sandbox shutdown failed");
        process.exitCode = 1;
      });
    });
  }
}
