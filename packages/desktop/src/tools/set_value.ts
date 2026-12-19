// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, ref, timeoutMs } from "../lib/tool.js";

/** Lets the agent replace an element's value directly through its accessibility value, such as a field, slider, or spin button. */
export default desktopTool("set_value", {
  description:
    "Replace an element's value directly through its accessibility value, such as a field, slider, or spin button.",
  inputSchema: z.object({ ref, value: z.string(), timeoutMs }),
});
