import { asSchema } from "ai";

import { browserCalls, browserFixture } from "../testing.js";

export async function fixture() {
  const f = browserFixture();
  const resources = new AsyncDisposableStack();
  const { call, codeMode } = browserCalls(f.sandbox, resources, f.lifetime.signal);
  const schema = await asSchema(codeMode.discoveredInputSchema!).jsonSchema;
  const js = schema.properties?.js;
  if (!js || typeof js !== "object" || !js.description) throw new Error("Missing Code Mode guide");
  return { ...f, call, resources, codeMode, guide: js.description };
}
