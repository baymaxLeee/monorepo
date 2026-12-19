// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { application, desktopTool } from "../lib/tool.js";

/** Lets the agent launch an application on the desktop, attaching to an already running instance. */
export default desktopTool("launch", {
  description:
    "Open an installed application on the user’s Mac by name or bundle identifier. It may come to the foreground.",
  inputSchema: z.object({
    app: application.describe(
      "Installed Mac application name or bundle identifier, such as Calculator or com.apple.TextEdit.",
    ),
    activate: z.boolean().default(true).describe("Wait for a window and bring it to the front."),
    timeout: z.number().int().positive().optional().describe("Upper bound for the launch in ms (default 30000)."),
  }),
});
