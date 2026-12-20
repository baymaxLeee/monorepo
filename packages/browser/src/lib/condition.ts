import { setTimeout as delay } from "node:timers/promises";

import type { BrowserToolContext } from "./browser.js";

export const DEFAULT_CONDITION_MS = 2000;
export const timeout = { type: "integer", minimum: 1, default: DEFAULT_CONDITION_MS } as const;
export class ConditionError extends Error {}
export type Waiting = Parameters<NonNullable<BrowserToolContext["waiting"]>>[0];

export function condition(ctx: BrowserToolContext, timeoutMs: unknown) {
  const deadline = performance.now() + (typeof timeoutMs === "number" ? timeoutMs : DEFAULT_CONDITION_MS);
  let previous: Waiting | undefined;
  const check = () => {
    ctx.abortSignal.throwIfAborted();
    if (performance.now() >= deadline)
      throw new ConditionError(`Timed out waiting for page state (${previous ?? "ready"}).`);
  };
  const wait = async (reason: Waiting) => {
    ctx.abortSignal.throwIfAborted();
    if (previous !== reason) ctx.waiting?.(reason);
    previous = reason;
    const remaining = deadline - performance.now();
    if (remaining > 0)
      await delay(Math.min(reason === "moving" ? 16 : 40, remaining), undefined, { signal: ctx.abortSignal });
    check();
  };
  return {
    deadline,
    wait,
    ready() {
      check();
      // The hit test is part of the click. Do not flash "ready" between
      // successive native refusals while the same overlay remains visible.
      if (previous === "covered") return;
      if (previous) ctx.ready?.();
      previous = undefined;
    },
  };
}
