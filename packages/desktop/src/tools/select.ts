// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool, ref, timeoutMs } from "../lib/tool.js";

/** Lets the agent select an option in a list, combo box, or dropdown by its visible text. */
export default desktopTool("select", {
  description: "Select an option in a list, combo box, or dropdown by its visible text.",
  inputSchema: z.object({ ref, value: z.string().describe("The option to select."), timeoutMs }),
});
