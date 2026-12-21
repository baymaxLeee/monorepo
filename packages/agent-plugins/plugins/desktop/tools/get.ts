// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, ref } from "../lib/tool.js";

/** Lets the agent read one property of an element, such as its text, value, title, bounds, role, or states. */
export default desktopTool("get", {
  description: "Read one property of an element: text (what a person reads), value, title, bounds, role, or states.",
  inputSchema: z.object({
    ref,
    property: z.enum(["text", "value", "title", "bounds", "role", "states"]).default("text"),
  }),
});
