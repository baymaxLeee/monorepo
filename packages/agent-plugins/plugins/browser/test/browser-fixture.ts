import { browserCalls, browserFixture } from "./testing.js";

export async function fixture() {
  const f = browserFixture();
  const resources = new AsyncDisposableStack();
  const { call, workflow } = browserCalls(f.sandbox, resources, f.lifetime.signal);
  return { ...f, call, resources, workflow };
}
