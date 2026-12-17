import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { closeServer } from "@backend/platform-node/lifecycle";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { defineHandler } from "hono/handler";

import { prepareWorkerEnvironment } from "../config/worker.js";
import { logger } from "../infrastructure/observability/worker-logger.js";

type WorkflowHandler = (request: Request) => Response | Promise<Response>;
type WorkflowHandlerModule = Readonly<Record<string, WorkflowHandler | undefined>>;

const workflowOutput = resolve("node_modules/.workflow-dev");
const importHandler = (name: string) =>
  import(pathToFileURL(resolve(workflowOutput, `${name}.mjs`)).href) as Promise<WorkflowHandlerModule>;
let runtimePromise: Promise<WorkflowHandlerModule> | undefined;

function loadRuntime() {
  runtimePromise ??= importHandler("workflows");
  return runtimePromise;
}
export async function run() {
  const settings = prepareWorkerEnvironment();
  const [{ createWorkerApp }, { startWorker }] = await Promise.all([
    import("./worker.js"),
    import("./worker-runtime.js"),
  ]);
  const workerApp = createWorkerApp();
  const app = new Hono();
  app.all(
    "/.well-known/workflow/v1/flow",
    defineHandler(async (c) => {
      const handler = (await loadRuntime())[c.req.method];
      return handler ? handler(c.req.raw) : c.body(null, 405);
    }),
  );
  app.all(
    "/.well-known/workflow/v1/webhook/:token",
    defineHandler(async (c) => {
      const webhook = await importHandler("webhook");
      const handler = webhook[c.req.method];
      return handler ? handler(c.req.raw) : c.body(null, 405);
    }),
  );
  app.route("/", workerApp);

  const server = serve({ fetch: app.fetch, port: settings.port }, (info) => {
    logger.info({ port: info.port, workflowWatch: false }, "listening");
  });

  await once(server, "listening");
  startWorker(workerApp.drainRequests, () => closeServer(server));
}
