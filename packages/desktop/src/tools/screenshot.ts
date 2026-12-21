// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { app, desktopTool, windowId } from "../lib/tool.js";

export default desktopTool("screenshot", {
  description:
    "Capture one requested Mac window by app or windowId. Prefer the accessibility tree for text. After moving, resizing or restoring, refresh with list_windows and wait for visibility. On STALE_REF refresh the window and retry only the capture. Link the published PNG's workspace_path beside the finding.",
  inputSchema: z
    .object({ app, windowId })
    .refine((input) => !!(input.app || input.windowId), "Select a specific Mac application or window."),
});
