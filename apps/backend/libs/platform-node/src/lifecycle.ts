import type { Server } from "node:net";

export type Stop = () => Promise<void>;

export function periodic(
  intervalMs: number,
  run: (signal: AbortSignal) => Promise<void>,
  onError: (error: unknown) => void,
  immediate = false,
): Stop {
  const abort = new AbortController();
  let pending: Promise<void> | undefined;
  function tick() {
    if (pending || abort.signal.aborted) return;
    pending = Promise.resolve()
      .then(() => run(abort.signal))
      .catch(onError)
      .finally(() => {
        pending = undefined;
      });
  }
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  if (immediate) tick();
  return async () => {
    clearInterval(timer);
    abort.abort();
    await pending;
  };
}

export async function stopTogether(stops: Stop[]): Promise<void> {
  const results = await Promise.allSettled(stops.map(async (stop) => stop()));
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length) throw new AggregateError(errors, "concurrent shutdown failed");
}

export function shutdownOnce(...steps: Array<() => void | Promise<void>>): Stop {
  let pending: Promise<void> | undefined;
  async function close() {
    const errors: unknown[] = [];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "multiple shutdown steps failed");
  }
  return () => (pending ??= close());
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
