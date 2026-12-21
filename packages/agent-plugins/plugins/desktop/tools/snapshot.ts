// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { app, desktopTool, surface, windowId } from "../lib/tool.js";

/** Lets the agent read an app window's accessibility tree, whose actionable elements carry the refs the other desktop tools accept. */
export default desktopTool("snapshot", {
  description:
    "Read the window's accessibility tree. For dense apps start with skeleton then drill into root. Copy refs (@<snapshot>:eN) exactly. Refresh on SNAPSHOT_NOT_FOUND, STALE_REF or saved_ref_ambiguous. For identity_not_unique choose a unique control. For identity_unproven increase timeoutMs to let the tree load.",
  inputSchema: z.object({
    app,
    windowId,
    surface,
    root: z
      .string()
      .optional()
      .describe("Drill into this ref's subtree from an earlier snapshot instead of the whole window."),
    skeleton: z
      .boolean()
      .optional()
      .describe(
        "Shallow map of a dense app, with children_count on cut branches. Never use on a menu or dialog surface.",
      ),
    interactiveOnly: z.boolean().default(true).describe("Only include elements you can act on."),
    compact: z.boolean().default(true).describe("Collapse single-child unnamed wrappers."),
    maxDepth: z.number().int().positive().max(50).optional().describe("Maximum tree depth (default 10)."),
    includeBounds: z.boolean().optional().describe("Include element bounds."),
    timeoutMs: z.number().int().positive().optional().describe("Observation deadline (default 3000)."),
  }),
});
