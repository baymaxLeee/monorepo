import { requestLogger, traceMiddleware } from "@backend/platform-node/foundation";
import { Hono } from "hono";
import { defineHandler, defineMiddleware } from "hono/handler";
import { HTTPException } from "hono/http-exception";

import { internalAuthMiddleware } from "../api/http/middleware/worker-auth.js";
import { problemJson } from "../api/http/problem.js";
import { generationRoutes, searchRoute } from "../api/http/routes/generations.js";
import { getWorkerSettings } from "../config/worker.js";
import { searchProviders } from "../infrastructure/clients/search.js";
import { storageClient } from "../infrastructure/clients/storage.js";
import { checkReadiness, currentBootState, isBootReady } from "../infrastructure/health/worker-readiness.js";
import { logger } from "../infrastructure/observability/worker-logger.js";
import { availableMedia, resolveToolActor } from "../infrastructure/provider/capability-validation.js";
import { generationTasks } from "./worker-runtime.js";

export function createApp() {
  const app = new Hono();

  app.use("*", traceMiddleware());
  app.use("*", requestLogger(logger));

  app.get(
    "/healthz",
    defineHandler((c) => c.json({ status: "ok" })),
  );
  app.get(
    "/livez",
    defineHandler((c) =>
      c.json(
        { status: currentBootState() === "failed" ? "failed" : "ok" },
        currentBootState() === "failed" ? 503 : 200,
      ),
    ),
  );
  app.get(
    "/readyz",
    defineHandler(async (c) => {
      const report = await checkReadiness();
      return c.json(
        {
          status: report.ok ? "ok" : "degraded",
          boot: report.boot,
          postgres: report.postgres,
          workflow_world: report.workflowWorld,
          ...(report.error ? { error: report.error } : {}),
        },
        report.ok ? 200 : 503,
      );
    }),
  );

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    const { status, body } = problemJson(err);
    return c.json(body, status as 400);
  });

  const api = new Hono();
  api.use(
    "*",
    defineMiddleware(async (c, next) => {
      if (!isBootReady()) {
        return c.json({ code: "service_starting", message: "tools service is not ready" }, 503);
      }
      await next();
    }),
  );
  api.use("*", internalAuthMiddleware(resolveToolActor));
  api.route("/", searchRoute(searchProviders(getWorkerSettings())));
  api.route("/", generationRoutes(generationTasks, availableMedia, storageClient));
  app.route("/", api);

  return app;
}
