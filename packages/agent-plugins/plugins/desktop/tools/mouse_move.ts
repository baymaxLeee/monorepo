import { z } from "zod";

import { desktopTool, xy } from "../lib/tool.js";

/** Lets the agent move the pointer to absolute screen coordinates. Requires the extension to run `headed`. */
export default desktopTool("mouse_move", {
  description: "Move the pointer to absolute screen coordinates.",
  inputSchema: z.object({ xy }),
});
