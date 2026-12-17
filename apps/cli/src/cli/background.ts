import { fork } from "node:child_process";
import { join } from "node:path";

import { resolveRuntimeHome } from "@repo/runtime-local/home";

export type BackgroundTurn = { origin: string; scope: string; id: string; turnId: string };

// The foreground connection must outlive the new client's handshake. Only the
// target crosses IPC. The client authenticates through the native login store.
export async function runInBackground(target: BackgroundTurn, signal: AbortSignal) {
  signal.throwIfAborted();
  const home = resolveRuntimeHome();
  const child = fork(join(__dirname, "background-client.cjs"), [], {
    detached: true,
    stdio: "ignore",
    execArgv: [],
    cwd: home,
    env: { COMER_HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  });
  const ready = Promise.withResolvers<void>();
  const failed = () => ready.reject(new Error("Could not move the task to the background. The session is still open."));
  child.once("error", failed);
  child.once("disconnect", failed);
  child.once("message", (message) => {
    if (message === true) ready.resolve();
    else if (typeof message === "string")
      ready.reject(new Error("Could not move the task to the background · " + message));
    else failed();
  });
  signal.addEventListener("abort", failed, { once: true });
  try {
    child.send(target);
    await ready.promise;
    child.unref();
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    signal.removeEventListener("abort", failed);
    if (child.connected) child.disconnect();
  }
}
