import type { StoredRuntimeSession } from "./session.js";
import type { SessionHostPorts } from "./turn-step-types.js";

/** Use only the prefix already observed by the current Turn's publisher. */
export async function publishedState(session: StoredRuntimeSession, host: SessionHostPorts, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let projection = await session.load();
  for (;;) {
    await host.publishedThrough(projection.position, signal);
    signal?.throwIfAborted();
    const current = await session.load();
    if (current.position === projection.position) return current;
    projection = current;
  }
}
