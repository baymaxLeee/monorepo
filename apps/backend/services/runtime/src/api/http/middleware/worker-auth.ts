import { timingSafeEqual } from "node:crypto";

import type { Context } from "hono";
import { defineMiddleware } from "hono/handler";

import { UnauthorizedError } from "../../../application/errors.js";
import { getWorkerSettings } from "../../../config/worker.js";

const ALLOWED_CALLERS = new Set(["runtime"]);

export type WorkerAuthEnv = { Variables: { callerService: string } };

export const internalAuthMiddleware = defineMiddleware<WorkerAuthEnv>(async (c: Context<WorkerAuthEnv>, next) => {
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
  c.set("callerService", caller);
  await next();
});

export function requireCallerService(c: Context<WorkerAuthEnv>): string {
  const caller = c.get("callerService");
  if (!caller) {
    throw new UnauthorizedError("missing caller service context");
  }
  return caller;
}
