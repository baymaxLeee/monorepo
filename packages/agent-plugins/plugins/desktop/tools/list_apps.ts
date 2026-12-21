// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent list running GUI applications with the names the other tools accept for `app`. */
export default desktopTool("list_apps", {
  description: "List running GUI applications with the names the other tools accept for app.",
  inputSchema: z.object({ app: z.string().optional().describe("Filter by name substring.") }),
});
