// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent read the desktop clipboard as text. */
export default desktopTool("clipboard_get", {
  description: "Read the desktop clipboard as text.",
  inputSchema: z.object({}),
  deferred: true,
});
