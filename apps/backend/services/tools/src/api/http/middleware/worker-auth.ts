import { timingSafeEqual } from "node:crypto";

import type { Context } from "hono";
import { defineMiddleware } from "hono/handler";

import { actorSchema, type Actor } from "../../../application/capability.js";
import { UnauthorizedError } from "../../../application/errors.js";
import { getWorkerSettings } from "../../../config/worker.js";

const ALLOWED_CALLERS = new Set(["gateway", "runtime"]);

export type WorkerAuthEnv = { Variables: { callerService: string; actor: Actor } };

export const internalAuthMiddleware = (resolveToolActor: (grant: string) => Promise<Actor>) =>
  defineMiddleware<WorkerAuthEnv>(async (c: Context<WorkerAuthEnv>, next) => {
    const caller = c.req.header("X-Caller-Service");
    const token = c.req.header("X-Internal-Token");
    const expected =
      caller && ALLOWED_CALLERS.has(caller) ? getWorkerSettings().internalServiceTokens[caller] : undefined;
    if (!caller || !token || !expected) {
      throw new UnauthorizedError("invalid internal service credentials");
    }
    const actualBytes = Buffer.from(token);
    const expectedBytes = Buffer.from(expected);
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
      throw new UnauthorizedError("invalid internal service credentials");
    }
    const actor =
      caller === "gateway"
        ? actorSchema.safeParse({
            userId: c.req.header("X-Auth-User-ID"),
            workspaceId: c.req.header("X-Auth-Workspace-ID"),
            tenantId: c.req.header("X-Auth-Tenant-ID"),
          })
        : actorSchema.safeParse(await resolveToolActor(c.req.header("X-Tool-Grant") ?? "").catch(() => null));
    if (!actor.success) throw new UnauthorizedError("missing or invalid tools authorization");
    c.set("actor", actor.data);
    c.set("callerService", caller);
    await next();
  });
