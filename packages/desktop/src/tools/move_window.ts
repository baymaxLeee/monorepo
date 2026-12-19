// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { app, desktopTool, windowId } from "../lib/tool.js";

/** Lets the agent move an app window to a screen position. */
export default desktopTool("move_window", {
  description: "Move an app window to a screen position.",
  inputSchema: z.object({ app, windowId, x: z.number(), y: z.number() }),
  deferred: true,
});
