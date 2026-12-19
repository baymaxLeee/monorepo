// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, ref, timeoutMs } from "../lib/tool.js";

/** Lets the agent scroll a scrollable element with wheel input. */
export default desktopTool("scroll", {
  description: "Scroll a scrollable element. Prefer scroll_to for a specific element.",
  inputSchema: z.object({
    ref,
    direction: z.enum(["up", "down", "left", "right"]).default("down"),
    amount: z.number().int().positive().default(3).describe("Scroll units."),
    timeoutMs,
  }),
  deferred: true,
});
