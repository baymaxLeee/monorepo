// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { app, desktopTool, windowId } from "../lib/tool.js";

export default desktopTool("screenshot", {
  description:
    "Capture one authorized Mac window as a PNG. Specify app or windowId. Publish the PNG to the workspace and link its workspace_path as a Markdown image in the final answer.",
  inputSchema: z
    .object({ app, windowId })
    .refine((input) => !!(input.app || input.windowId), "Select a specific Mac application or window."),
});
