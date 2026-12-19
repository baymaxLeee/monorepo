// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, point } from "../lib/tool.js";

/** Lets the agent move the pointer over an element or to screen coordinates. Requires the extension to run `headed`. */
export default desktopTool("hover", {
  description: "Move the pointer over an element or to screen coordinates.",
  inputSchema: z.object({ target: point }),
  deferred: true,
});
