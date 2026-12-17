import { timingSafeEqual } from "node:crypto";

import { requestLogger, traceMiddleware } from "@backend/platform-node/foundation";
import { Hono } from "hono";
import { defineHandler, defineMiddleware } from "hono/handler";
import { HTTPException } from "hono/http-exception";
import type { Logger } from "pino";

import { problemJson } from "../api/http/problem.js";
import { createAgentsRoutes } from "../api/http/routes/agents.js";
import { createSessionsRoutes } from "../api/http/routes/sessions.js";
import type { TurnHost } from "../application/agent/runs/turn-host.js";
import { sessionProduct } from "../application/product.js";
import { createSessionAttachments } from "../application/session-attachments.js";
import { getServerSettings } from "../config/server.js";
import { attachmentStorage } from "../infrastructure/clients/attachments.js";
import { checkReadiness, currentBootState, isBootReady } from "../infrastructure/health/readiness.js";
import { logger } from "../infrastructure/observability/logger.js";
import { publishSessionFile } from "../infrastructure/persistence/session-files.js";
import { runs } from "./runs.js";
import { sessions } from "./sessions.js";
import { createTurnHost } from "./turn-host.js";

export function sessionAttachments() {
  return createSessionAttachments({
    storage: attachmentStorage,
    getSessionRecord: sessions.getSessionRecord,
    publish: publishSessionFile,
  });
}

export function createApp(dependencies: { turnHost?: TurnHost; logger?: Logger; drain?: AbortSignal } = {}) {
  const settings = getServerSettings();
  const turnHost = dependencies.turnHost ?? createTurnHost();
  const appLogger = dependencies.logger ?? logger;
  const app = new Hono();

  app.use("*", traceMiddleware());
  app.use("*", requestLogger(appLogger));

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
          redis: report.redis,
          ...(report.error ? { error: report.error } : {}),
        },
        report.ok ? 200 : 503,
      );
    }),
  );

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    const { status, body } = problemJson(err);
    if (status >= 500) {
      appLogger.error({ err, method: c.req.method, path: c.req.path }, "unhandled runtime request error");
    }
    return c.json(body, status as 400);
  });

  const api = new Hono();
  api.use(
    "*",
    defineMiddleware(async (c, next) => {
      if (!isBootReady()) {
        return c.json({ code: "service_starting", message: "runtime server is not ready" }, 503);
      }
      const actual = Buffer.from(c.req.header("X-Internal-Token") ?? "");
      const caller = c.req.header("X-Caller-Service");
      const token = caller === "canvas" || caller === "chat" ? settings.productTokens[caller] : undefined;
      const expected = token && Buffer.from(token);
      const valid = expected && actual.length === expected.length && timingSafeEqual(actual, expected);
      if (!valid) return c.json({ code: "unauthorized", message: "invalid Runtime caller" }, 401);
      await next();
    }),
  );
  api.use("/v1/sessions/:sessionId/*", async (c, next) => {
    const caller = c.req.header("X-Caller-Service");
    const id = c.req.param("sessionId");
    if (id && sessionProduct(id) !== caller) return c.json({ code: "not_found", message: "session not found" }, 404);
    if (
      caller === "canvas" &&
      (c.req.path.endsWith("/titles") || c.req.path.endsWith("/forks") || c.req.method === "DELETE")
    )
      return c.json({ code: "forbidden", message: "unsupported operation" }, 403);
    await next();
  });
  api.route("/v1/sessions", createSessionsRoutes({ runs, sessions, turnHost, attachments: sessionAttachments() }));
  api.route("/v1/sessions", createAgentsRoutes({ runs, sessions, turnHost, drain: dependencies.drain }));
  app.route("/", api);

  return app;
}
