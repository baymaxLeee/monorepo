import type { JSONSchema7 } from "@ai-sdk/provider";
import { z } from "zod";

import { BlockedClick, type BrowserToolContext } from "./browser.js";
import { condition, ConditionError, timeout, type Waiting } from "./condition.js";
import { inspect, type Box } from "./reads.js";

function sameBox(a: Box | undefined, b: Box) {
  return a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function requireUnique(count: number | undefined) {
  if (count !== undefined && count > 1)
    throw new ConditionError("Multiple elements match. Narrow the target before acting.");
}

export async function interact(
  name: string,
  args: Record<string, unknown>,
  timeoutMs: unknown,
  ctx: BrowserToolContext,
) {
  const selectors = (name === "drag" ? [args.source, args.target] : [args.selector]).map((selector) => {
    if (typeof selector !== "string") throw new ConditionError("Expected an element selector.");
    return selector;
  });
  const { wait, ready } = condition(ctx, timeoutMs);
  let located = ctx.located;
  // The native click checks stability and hit testing at the point of dispatch.
  // State-setting operations can address a hidden checkbox via its associated label.
  const toggle = name === "check" || name === "uncheck";
  const editing = name === "fill" || name === "type";
  const stable = name === "hover" || name === "drag" || name === "dblclick";
  let previous: (Box | undefined)[] = [];
  let highlight = ctx.demonstrate && (name === "click" || name === "dblclick");
  observe: for (;;) {
    const elements = await inspect(ctx, selectors, [
      "enabled",
      "disabled",
      ...(highlight ? (["style"] as const) : []),
      ...(!toggle ? (["visible", "box"] as const) : []),
      ...(editing ? (["readonly"] as const) : []),
    ]);
    let blocked: Waiting | undefined;
    for (const [i, element] of elements.entries()) {
      const ref = selectors[i]!.startsWith("@");
      requireUnique(element.count);
      if (ref && element.enabled === undefined) {
        // Component frameworks can replace a disabled button when enabling it.
        // Refresh the exact named locator once, before any dispatch. Raw refs
        // have no intent attached and must never be retargeted.
        if (located && located.ref === args.selector && selectors.length === 1) {
          const fresh = await resolveControl(located.input, ctx, wait, located.origin);
          args.selector = fresh.selector;
          selectors[0] = fresh.selector;
          located = undefined;
          previous = [];
          continue observe;
        }
        throw new ConditionError(
          "Stale ref. Use tools.locate with the known role and exact name or read a fresh snapshot.",
        );
      }
      if (
        (!ref && element.count !== 1) ||
        element.enabled === undefined ||
        (!toggle && (!element.visible || !element.box || element.box.width <= 0 || element.box.height <= 0))
      ) {
        blocked = "missing";
      } else if (
        !element.enabled ||
        element.disabled === undefined ||
        element.disabled?.toLowerCase() === "true" ||
        (editing && element.readonly !== null)
      ) {
        blocked = "disabled";
      } else if (stable && element.box && !sameBox(previous[i], element.box)) {
        blocked = "moving";
      }
    }
    previous = elements.map((element) => element.box);
    if (blocked) {
      await wait(blocked);
      continue;
    }
    ready();
    located = undefined;
    // The native highlight clears inline outlines after three seconds. Leave
    // styled elements untouched, and never re-highlight a blocked click.
    if (highlight && elements[0]?.style === null) {
      await ctx.call("agent_browser_highlight", { selector: selectors[0] }, ctx.abortSignal);
      highlight = false;
    }
    try {
      return await ctx.call("agent_browser_" + name, args, ctx.abortSignal);
    } catch (error) {
      // Only a native pre-dispatch refusal is safe to wait through. An unknown
      // outcome (including failed post-action observation) must never be replayed.
      if (!(error instanceof BlockedClick)) throw error;
      await wait(error.reason);
    }
  }
}

export const waitForChange = {
  name: "wait_for_change",
  core: true,
  effect: "read" as const,
  description: "Return the first text on a unique element that differs from the previous and known pending states.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      selector: { type: "string", minLength: 1 },
      previous: { type: "string" },
      pending: { type: "array", items: { type: "string" } },
      timeoutMs: timeout,
    },
    required: ["selector", "previous"],
  } satisfies JSONSchema7,
  async invoke(input: Record<string, unknown>, ctx: BrowserToolContext) {
    const { wait } = condition(ctx, input.timeoutMs);
    const selector = input.selector as string;
    const pending = new Set(input.pending as string[] | undefined);
    pending.add(input.previous as string);
    for (;;) {
      const [result] = await inspect(ctx, [selector], ["text"]);
      requireUnique(result!.count);
      if ((selector.startsWith("@") || result!.count === 1) && result!.text !== undefined && !pending.has(result!.text))
        return { text: result!.text };
      await wait("change");
    }
  },
};

const refs = z.record(z.string(), z.object({ role: z.string(), name: z.string().optional() }));
export const locate = {
  name: "locate",
  core: true,
  effect: "read" as const,
  description:
    "Get a fresh, unique ref by exact role and accessible name. Optionally scope the snapshot to a container.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      role: { type: "string", minLength: 1 },
      name: { type: "string", minLength: 1 },
      selector: { type: "string", minLength: 1 },
      timeoutMs: timeout,
    },
    required: ["role", "name"],
  } satisfies JSONSchema7,
  async invoke(input: Record<string, unknown>, ctx: BrowserToolContext) {
    const { wait } = condition(ctx, input.timeoutMs);
    return resolveControl(input, ctx, wait);
  },
};

async function resolveControl(
  input: Record<string, unknown>,
  ctx: BrowserToolContext,
  wait: ReturnType<typeof condition>["wait"],
  expectedOrigin?: string,
) {
  for (;;) {
    if (typeof input.selector === "string") {
      const [scope] = await inspect(ctx, [input.selector], ["visible"]);
      requireUnique(scope!.count);
      if (!scope!.visible || scope!.count !== 1) {
        await wait("missing");
        continue;
      }
    }
    const snapshot = await ctx.call(
      "agent_browser_snapshot",
      { interactive: true, selector: input.selector },
      ctx.abortSignal,
    );
    if (expectedOrigin && snapshot.origin !== expectedOrigin)
      throw new ConditionError("The page changed. Check the current page before acting.");
    const matches = Object.entries(refs.parse(snapshot.refs ?? {})).filter(
      ([, ref]) => ref.role === input.role && ref.name === input.name,
    );
    requireUnique(matches.length);
    if (matches.length === 1) {
      const selector = "@" + matches[0]![0];
      ctx.located =
        typeof snapshot.origin === "string" && /^https?:\/\//u.test(snapshot.origin)
          ? { ref: selector, origin: snapshot.origin, input }
          : undefined;
      return { selector };
    }
    await wait("missing");
  }
}

// Each native scroll already spans a browser round trip. Keep a short eased
// path, round cumulative offsets so the total distance is exact, and observe once.
export async function scroll(ctx: BrowserToolContext, args: Record<string, unknown>, amount: number) {
  const steps = Math.min(8, Math.ceil(Math.abs(amount) / 24));
  let moved = 0;
  for (let i = 1; i < steps; i++) {
    const offset = Math.round((amount * (1 - Math.cos((Math.PI * i) / steps))) / 2);
    await ctx.call("agent_browser_scroll", { ...args, amount: offset - moved, observe: false }, ctx.abortSignal);
    moved = offset;
  }
  return ctx.call("agent_browser_scroll", { ...args, amount: amount - moved }, ctx.abortSignal);
}
