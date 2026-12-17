import { webSearchInputSchema } from "@repo/platform-client/contracts";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createFactory } from "hono/factory";

import { referenceSchema, generationSchema, cancelSchema, type Generations } from "../../../application/generations.js";
import { webSearch, type SearchProvider } from "../../../application/web-search.js";
import type { WorkerAuthEnv } from "../middleware/worker-auth.js";

function scope(c: Context<WorkerAuthEnv>) {
  return { callerService: c.get("callerService"), actor: c.get("actor") };
}

export function createOperations(generations: Generations, providers: SearchProvider[]) {
  const { defineHandler } = createFactory<WorkerAuthEnv>();
  const operations = new Hono<WorkerAuthEnv>();
  const regularBodyLimit = bodyLimit({ maxSize: 2 * 1024 * 1024 });

  operations.post(
    "/search",
    regularBodyLimit,
    defineHandler({ json: webSearchInputSchema })(async (c, { json }) => {
      c.header("Cache-Control", "no-store");
      return c.json(await webSearch(providers, json, c.req.raw.signal));
    }),
  );

  operations.post(
    "/generations/references",
    regularBodyLimit,
    defineHandler({ json: referenceSchema })(async (c, { json }) => {
      c.header("Cache-Control", "no-store");
      return c.json(await generations.prepare(scope(c), json));
    }),
  );
  operations.post(
    "/generations",
    regularBodyLimit,
    defineHandler({ json: generationSchema })(async (c, { json }) => {
      c.header("Cache-Control", "no-store");
      return c.json(await generations.generate(scope(c), json, c.req.raw.signal));
    }),
  );
  operations.post(
    "/generations/cancel",
    regularBodyLimit,
    defineHandler({ json: cancelSchema })(async (c, { json }) => {
      c.header("Cache-Control", "no-store");
      return c.json(await generations.cancel(scope(c), json));
    }),
  );
  return operations;
}
