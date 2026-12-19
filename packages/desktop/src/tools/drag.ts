// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, point } from "../lib/tool.js";

/** Lets the agent drag from one element or point to another. Requires the extension to run `headed`. */
export default desktopTool("drag", {
  description: "Drag from one element or point to another.",
  inputSchema: z.object({ from: point, to: point }),
  deferred: true,
});
