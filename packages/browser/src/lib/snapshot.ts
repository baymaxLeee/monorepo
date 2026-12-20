import type { JSONSchema7 } from "@ai-sdk/provider";
import { z } from "zod";

import type { BrowserToolContext } from "./browser.js";
import { condition, timeout } from "./condition.js";

const revision = z.object({ revision: z.number(), baseRevision: z.number() });
const patch = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("full"),
    tree: z.string(),
    refs: z.record(z.string(), z.unknown()),
    revision: z.number(),
  }),
  revision.extend({ kind: z.literal("unchanged") }),
  revision.extend({
    kind: z.literal("delta"),
    changes: z.array(z.unknown()),
    treeChange: z.object({ startLine: z.number(), deleteCount: z.number(), lines: z.array(z.string()) }).optional(),
  }),
]);

// The CLI nests revisioned snapshots. Keep the string and ref map usable for
// every mode while distinguishing changed lines from a complete view.
export function snapshotResult(data: Record<string, unknown>) {
  if (typeof data.snapshot === "string") return { ...data, snapshot: data.snapshot, refs: data.refs ?? {} };
  const { snapshot, ...metadata } = data;
  const result = patch.parse(snapshot);
  if (result.kind === "full") {
    const { tree, ...rest } = result;
    return { ...metadata, ...rest, snapshot: tree };
  }
  return {
    ...metadata,
    ...result,
    snapshot: result.kind === "delta" ? (result.treeChange?.lines.join("\n") ?? "") : "",
    refs: {},
  };
}

// A status may have no usable selector, or its entire node may be replaced.
// Observe the same region until known pending text leaves the accessible view.
export const waitForView = {
  name: "wait_for_view",
  core: true,
  effect: "read" as const,
  description: "Read a compact view with static text and fresh refs. Wait only while it contains a pending phrase.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      pending: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
      selector: { type: "string", minLength: 1 },
      timeoutMs: timeout,
    },
    required: ["pending"],
  } satisfies JSONSchema7,
  async invoke(input: Record<string, unknown>, ctx: BrowserToolContext) {
    const { wait } = condition(ctx, input.timeoutMs);
    const pending = input.pending as string[];
    const options = { interactive: false, compact: true, selector: input.selector };
    const read = async (delta: boolean) => {
      const mode = delta ? { delta: true } : { full: true };
      const data = await ctx.call("agent_browser_snapshot", { ...options, ...mode }, ctx.abortSignal);
      return snapshotResult(data);
    };
    let view = await read(false);
    for (;;) {
      // A patch may omit the line that is still pending. Require a full view
      // before testing the text or publishing refs, even after an unrelated edit.
      if (!("kind" in view) || view.kind === "full") {
        const { snapshot, refs } = view;
        if (!pending.some((text) => snapshot.includes(text))) return { snapshot, refs };
      }
      await wait("change");
      view = await read(true);
      if ("kind" in view && view.kind === "delta") view = await read(false);
    }
  },
};
