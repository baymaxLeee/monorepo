// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, ref, timeoutMs } from "../lib/tool.js";

/** Lets the agent insert text into a text field or editor. */
export default desktopTool("type", {
  description: "Insert text into a text field or editor.",
  inputSchema: z.object({ ref, text: z.string(), timeoutMs }),
});
