import { timingSafeEqual } from "node:crypto";

import { createLogger, traceMiddleware, requestLogger } from "@backend/platform-node/foundation";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { defineHandler, defineMiddleware } from "hono/handler";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import type { SandboxSettings } from "../config/sandbox.js";
import { continueSchema, scopeSchema, startSchema, workspaceEditSchema } from "../sandbox/contracts.js";
import { Engine, resourceName, SandboxNotFoundError, SandboxScopeSupersededError } from "../sandbox/engine.js";

const sessionParamSchema = z.object({ id: z.string().min(1) });
const processParamSchema = sessionParamSchema.extend({ processId: z.string().min(1) });
const fileQuerySchema = z.object({ path: z.string().min(1) });
const fileWriteQuerySchema = fileQuerySchema.extend({
  mode: z.enum(["create", "overwrite"]).optional(),
  expected_sha256: z.string().optional(),
});
const fileDeleteQuerySchema = fileQuerySchema.extend({ expected_sha256: z.string().min(1) });
const encodedScopeSchema = z
  .string()
  .transform((value, context) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue({ code: "custom", message: "sandbox scope must be valid JSON" });
      return z.NEVER;
    }
  })
  .pipe(scopeSchema);
const sandboxScopeHeaderSchema = z
  .object({ "x-sandbox-scope": encodedScopeSchema })
  .transform((headers) => headers["x-sandbox-scope"]);

export function createApp(config: SandboxSettings, engine = new Engine(config)) {
  const app = new Hono();
  const logger = createLogger({ service: "runtime-sandbox" });
  let active = 0;
  let requests = 0;
  let failures = 0;
  let duration = 0;
  let readyUntil = 0;
  let readiness: Promise<void> | undefined;
  app.use("*", traceMiddleware(), requestLogger(logger));
  app.get(
    "/livez",
    defineHandler((c) => c.json({ status: "ok" })),
  );
  app.get(
    "/healthz",
    defineHandler((c) => c.json({ status: "ok" })),
  );
  app.get(
    "/readyz",
    defineHandler(async (c) => {
      try {
        if (!readiness || Date.now() >= readyUntil) {
          readyUntil = Date.now() + 5000;
          readiness = engine.ready();
        }
        await readiness;
        return c.json({ status: "ok" });
      } catch {
        return c.json({ status: "unavailable" }, 503);
      }
    }),
  );
  app.get(
    "/metrics",
    defineHandler((c) =>
      c.text(
        `sandbox_requests_total ${requests}\nsandbox_request_failures_total ${failures}\nsandbox_active_requests ${active}\nsandbox_request_duration_seconds_sum ${duration}\nsandbox_request_duration_seconds_count ${requests}\n`,
      ),
    ),
  );
  app.use(
    "/sessions/*",
    defineMiddleware(async (c, next) => {
      const actual = Buffer.from(c.req.header("X-Internal-Token") ?? "");
      const expected = Buffer.from(config.runtimeToken);
      if (
        c.req.header("X-Caller-Service") !== "runtime" ||
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      ) {
        return c.json({ message: "invalid caller credentials" }, 401);
      }
      await next();
    }),
  );
  app.use(
    "/sessions/*",
    defineMiddleware(async (c, next) => {
      if (active >= config.maxRequests) {
        c.header("Retry-After", "1");
        return c.json({ message: "sandbox controller is at capacity" }, 503);
      }
      active++;
      requests++;
      const start = performance.now();
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          active--;
          duration += (performance.now() - start) / 1000;
        }
      };
      try {
        if (c.req.method === "POST") await bodyLimit({ maxSize: 1048576 })(c, next);
        else await next();
        if (c.res.status >= 400) failures++;
        if (c.req.method === "GET" && c.req.path.endsWith("/files") && c.res.body) {
          const reader = c.res.body.getReader();
          const body = new ReadableStream({
            async pull(controller) {
              try {
                const result = await reader.read();
                if (result.done) {
                  release();
                  controller.close();
                } else controller.enqueue(result.value);
              } catch (error) {
                failures++;
                release();
                controller.error(error);
              }
            },
            async cancel(reason) {
              release();
              await reader.cancel(reason);
            },
          });
          c.res = new Response(body, { status: c.res.status, headers: c.res.headers });
        } else release();
      } catch (error) {
        failures++;
        release();
        throw error;
      }
    }),
  );
  app.post(
    "/sessions",
    defineHandler({ json: scopeSchema })(async (c, { json }) =>
      c.json(await engine.create(json, c.req.raw.signal), 201),
    ),
  );
  app.delete(
    "/sessions",
    defineHandler({ header: sandboxScopeHeaderSchema })(async (c, { header: scope }) => {
      await engine.destroy(resourceName(scope), scope);
      return c.json({ destroyed: true });
    }),
  );
  app.post(
    "/sessions/:id/commands",
    defineHandler({ param: sessionParamSchema, json: startSchema })(async (c, { param, json }) => {
      const { scope, ...input } = json;
      if (input.timeout_ms !== undefined && input.timeout_ms > config.commandTimeoutMs)
        return c.json({ message: "command timeout exceeds configured maximum" }, 400);
      return c.json(await engine.process(param.id, scope, { ...input, op: "start" }));
    }),
  );
  app.post(
    "/sessions/:id/processes/:processId",
    defineHandler({ param: processParamSchema, json: continueSchema })(async (c, { param, json }) => {
      const { scope, ...input } = json;
      return c.json(
        await engine.process(param.id, scope, {
          ...input,
          op: input.chars || input.stdin_base64 || input.close_stdin ? "write" : "poll",
          session_id: param.processId,
        }),
      );
    }),
  );
  app.delete(
    "/sessions/:id/processes",
    defineHandler({ param: sessionParamSchema, header: sandboxScopeHeaderSchema })(
      async (c, { param, header: scope }) => c.json(await engine.terminateAllProcesses(param.id, scope)),
    ),
  );
  app.delete(
    "/sessions/:id/processes/:processId",
    defineHandler({
      param: processParamSchema,
      header: sandboxScopeHeaderSchema,
    })(async (c, { param, header: scope }) => {
      return c.json(
        await engine.process(param.id, scope, {
          op: "cancel",
          session_id: param.processId,
          stdout_offset: 0,
          stderr_offset: 0,
          yield_time_ms: 0,
        }),
      );
    }),
  );
  app.put(
    "/sessions/:id/files",
    defineHandler({
      param: sessionParamSchema,
      query: fileWriteQuerySchema,
      header: sandboxScopeHeaderSchema,
    })(async (c, { param, query, header: scope }) => {
      if (!c.req.raw.body) return c.json({ message: "file body required" }, 400);
      await engine.upload(
        param.id,
        scope,
        query.path,
        c.req.raw.body,
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(config.ttlSeconds * 1000)]),
        c.req.header("X-Sandbox-Workspace-Edit") || undefined,
        query.mode
          ? {
              mode: query.mode,
              expectedSha256: query.expected_sha256,
            }
          : undefined,
      );
      return c.json({ saved: true });
    }),
  );
  app.get(
    "/sessions/:id/files",
    defineHandler({
      param: sessionParamSchema,
      query: fileQuerySchema,
      header: sandboxScopeHeaderSchema,
    })(async (c, { param, query, header: scope }) => {
      const result = await engine.download(
        param.id,
        scope,
        query.path,
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(config.ttlSeconds * 1000)]),
        c.req.header("X-Sandbox-Workspace-Edit") || undefined,
      );
      return new Response(result.body, { headers: { "Content-Type": "application/octet-stream" } });
    }),
  );
  app.delete(
    "/sessions/:id/files",
    defineHandler({
      param: sessionParamSchema,
      query: fileDeleteQuerySchema,
      header: sandboxScopeHeaderSchema,
    })(async (c, { param, query, header: scope }) => {
      await engine.deleteFile(
        param.id,
        scope,
        query.path,
        query.expected_sha256,
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(config.ttlSeconds * 1000)]),
      );
      return c.json({ deleted: true });
    }),
  );
  app.post(
    "/sessions/:id/snapshot",
    defineHandler({ param: sessionParamSchema, header: sandboxScopeHeaderSchema })(
      async (c, { param, header: scope }) => c.json(await engine.snapshot(param.id, scope)),
    ),
  );
  app.get(
    "/sessions/:id/inventory",
    defineHandler({ param: sessionParamSchema, header: sandboxScopeHeaderSchema })(
      async (c, { param, header: scope }) => c.json(await engine.inventory(param.id, scope)),
    ),
  );
  app.post(
    "/sessions/:id/retain",
    defineHandler({ param: sessionParamSchema, header: sandboxScopeHeaderSchema })(
      async (c, { param, header: scope }) => c.json(await engine.retain(param.id, scope)),
    ),
  );
  app.post(
    "/sessions/:id/workspace-edits",
    defineHandler({
      param: sessionParamSchema,
      header: sandboxScopeHeaderSchema,
    })(async (c, { param, header: scope }) => {
      const token = c.req.header("X-Sandbox-Workspace-Edit") || undefined;
      return c.json(await engine.acquireWorkspaceEdit(param.id, scope, token), 201);
    }),
  );
  app.delete(
    "/sessions/:id/workspace-edits",
    defineHandler({
      param: sessionParamSchema,
      header: sandboxScopeHeaderSchema,
      json: workspaceEditSchema,
    })(async (c, { param, header: scope, json }) =>
      c.json(await engine.releaseWorkspaceEdit(param.id, scope, json.token)),
    ),
  );
  app.delete(
    "/sessions/:id",
    defineHandler({ param: sessionParamSchema, header: sandboxScopeHeaderSchema })(
      async (c, { param, header: scope }) => {
        await engine.destroy(param.id, scope);
        return c.json({ destroyed: true });
      },
    ),
  );
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof SandboxNotFoundError)
      return c.json({ code: "sandbox_not_found", message: error.message }, 404);
    if (error instanceof SandboxScopeSupersededError)
      return c.json({ code: "sandbox_scope_superseded", message: error.message }, 409);
    const invalid = error instanceof z.ZodError || error instanceof SyntaxError;
    return c.json({ message: invalid ? "invalid sandbox request" : error.message }, invalid ? 400 : 422);
  });
  return app;
}
