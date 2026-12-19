// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { app, desktopTool, windowId } from "../lib/tool.js";

/** Lets the agent send a key or key combo, such as `return` or `cmd+s`, to an app or the focused window. */
export default desktopTool("press", {
  description: "Send a key or key combo, such as return, escape, cmd+s, or shift+tab, to an app or the focused window.",
  inputSchema: z.object({
    combo: z.string().describe("Key combo: return, escape, cmd+c, shift+tab ..."),
    app,
    windowId,
  }),
});
