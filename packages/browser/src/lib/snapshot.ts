import { z } from "zod";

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
  if (typeof data.snapshot === "string") return { ...data, refs: data.refs ?? {} };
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
