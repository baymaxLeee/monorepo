// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent check the desktop adapter's health, platform, and accessibility state. */
export default desktopTool("status", {
  description:
    "Check permissions without reading app content. If Accessibility is missing, stop and explain how to enable it for Comer or the terminal that started this session. Recheck when the user returns. Screen Recording is only needed for screenshots. Do not request it or pause other work if missing.",
  inputSchema: z.object({}),
});
