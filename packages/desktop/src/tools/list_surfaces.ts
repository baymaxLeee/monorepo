// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent list an app's accessibility surfaces: windows, open menus, sheets, and alerts. */
export default desktopTool("list_surfaces", {
  description: "List an app's accessibility surfaces: windows, open menus, sheets, and alerts.",
  inputSchema: z.object({ app: z.string().optional() }),
  deferred: true,
});
