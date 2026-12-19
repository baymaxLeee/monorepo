// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, xy } from "../lib/tool.js";

/** Lets the agent click at absolute screen coordinates. Requires the extension to run `headed`. */
export default desktopTool("mouse_click", {
  description: "Click at absolute screen coordinates. Prefer click on a ref.",
  inputSchema: z.object({
    xy,
    button: z.enum(["left", "right", "middle"]).default("left"),
    count: z.number().int().positive().max(3).default(1),
  }),
  deferred: true,
});
