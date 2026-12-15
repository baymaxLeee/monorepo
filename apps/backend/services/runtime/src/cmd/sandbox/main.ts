import { createLogger } from "@backend/platform-node/foundation";
import { serve } from "@hono/node-server";

import { createApp } from "../../bootstrap/sandbox-app.js";
import { getSandboxSettings } from "../../config/sandbox.js";
import { Engine } from "../../sandbox/engine.js";

try {
  process.loadEnvFile(".env.sandbox");
} catch {}
const config = getSandboxSettings();
const engine = new Engine(config);
const logger = createLogger({ service: "runtime-sandbox" });
const server = serve({ fetch: createApp(config, engine).fetch, port: config.port });
let reaping = false;
const reap = async () => {
  if (reaping) return;
  reaping = true;
  try {
    await engine.reap();
  } catch (error) {
    logger.error({ err: error }, "sandbox cleanup failed");
  } finally {
    reaping = false;
  }
};
void reap();
const timer = setInterval(() => void reap(), 30000);
timer.unref();
for (const event of ["SIGINT", "SIGTERM"] as const)
  process.on(event, () => {
    clearInterval(timer);
    server.close();
  });
