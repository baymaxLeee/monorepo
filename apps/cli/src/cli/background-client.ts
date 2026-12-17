import { once } from "node:events";

import type { LocalSessionState } from "@repo/runtime-local/bridge";

import type { BackgroundTurn } from "./background.ts";
import { sessionConnection } from "./connection.ts";

// Hold an authenticated connection only for the selected turn. Session updates
// are broadcast independently of stream subscriptions, including tool waits.
async function follow({ origin, scope, id, turnId }: BackgroundTurn) {
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  process.once("disconnect", stop);
  const running = (state: LocalSessionState) => state.status === "running" && state.turnId === turnId;
  const transport = sessionConnection(
    origin,
    lifetime.signal,
    true,
    (event) => {
      if (event.type === "runtime-error" || (event.type === "session-removed" && event.sessionId === id)) stop();
      if (event.type === "session-updated" && event.sessionSnapshot.id === id && !running(event.sessionSnapshot))
        stop();
    },
    scope,
  );
  try {
    await transport.start(false);
    const client = await transport.connection();
    const state = await client.call<LocalSessionState>("get", { id });
    if (lifetime.signal.aborted || !running(state)) throw new Error("The task changed. Choose an action again.");
    process.off("disconnect", stop);
    process.send!(true, (error) => {
      if (error) stop();
    });
    await once(lifetime.signal, "abort");
  } finally {
    stop();
    await transport.close();
  }
}

process.title = "comer background";
process.once("message", (target: BackgroundTurn) => {
  void follow(target).catch((error: unknown) => {
    if (process.connected)
      process.send!(error instanceof Error ? error.message : "Could not connect to the local server.");
    process.exitCode = 1;
  });
});
