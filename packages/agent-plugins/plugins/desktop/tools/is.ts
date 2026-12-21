// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, ref } from "../lib/tool.js";

/** Lets the agent check one element state: visible, enabled, checked, focused, expanded, or selected. */
export default desktopTool("is", {
  description: "Check one element state: visible, enabled, checked, focused, expanded, or selected.",
  inputSchema: z.object({
    ref,
    property: z.enum(["visible", "enabled", "checked", "focused", "expanded", "selected"]).default("visible"),
  }),
});
