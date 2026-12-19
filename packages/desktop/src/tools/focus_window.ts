// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { app, desktopTool, windowId } from "../lib/tool.js";

/** Lets the agent bring a window to the front and confirm it has focus. Requires the extension to run `headed`. */
export default desktopTool("focus_window", {
  description: "Bring a window to the front and confirm it has focus.",
  inputSchema: z.object({
    windowId,
    app,
    title: z.string().optional().describe("Window title (partial match)."),
  }),
  deferred: true,
});
