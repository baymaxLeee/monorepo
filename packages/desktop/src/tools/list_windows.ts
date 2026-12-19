// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent list visible windows with their ids, titles, apps, bounds, and focus state. */
export default desktopTool("list_windows", {
  description: "List visible windows with their ids, titles, apps, bounds, and focus state.",
  inputSchema: z.object({ app: z.string().optional().describe("Filter by exact app name.") }),
});
