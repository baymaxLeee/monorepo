// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent check the desktop adapter's health, platform, and accessibility state. */
export default desktopTool("status", {
  description:
    "Check macOS Accessibility and Screen Recording without reading app content. Only missing Accessibility prompts here. Screen Recording is optional for all actions except screenshot.",
  inputSchema: z.object({}),
});
