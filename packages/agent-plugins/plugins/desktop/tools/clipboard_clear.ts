import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent clear the desktop clipboard. Requires the extension to run `headed`. */
export default desktopTool("clipboard_clear", {
  description: "Clear the desktop clipboard.",
  inputSchema: z.object({}),
});
