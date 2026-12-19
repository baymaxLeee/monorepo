// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { app, desktopTool, windowId } from "../lib/tool.js";

/** Lets the agent resize an app window in pixels. */
export default desktopTool("resize_window", {
  description: "Resize an app window in pixels.",
  inputSchema: z.object({
    app,
    windowId,
    width: z.number().positive(),
    height: z.number().positive(),
  }),
  deferred: true,
});
