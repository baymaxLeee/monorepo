import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

/** Lets the agent list connected displays with their bounds and scale factor. */
export default desktopTool("list_displays", {
  description: "List connected displays with bounds and scale factor.",
  inputSchema: z.object({}),
});
