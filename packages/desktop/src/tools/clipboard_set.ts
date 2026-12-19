// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent write text to the desktop clipboard. Requires the extension to run `headed`. */
export default desktopTool("clipboard_set", {
  description: "Write text to the desktop clipboard.",
  inputSchema: z.object({ text: z.string() }),
  deferred: true,
});
