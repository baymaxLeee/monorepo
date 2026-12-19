// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, xy } from "../lib/tool.js";

/** Lets the agent scroll the mouse wheel at screen coordinates. Requires the extension to run `headed`. */
export default desktopTool("mouse_wheel", {
  description: "Scroll the mouse wheel at screen coordinates. Positive dy scrolls up.",
  inputSchema: z.object({
    xy,
    dy: z.number().optional().describe("Vertical lines; positive up, negative down (default -3)."),
    dx: z.number().optional().describe("Horizontal lines; positive right."),
  }),
  deferred: true,
});
