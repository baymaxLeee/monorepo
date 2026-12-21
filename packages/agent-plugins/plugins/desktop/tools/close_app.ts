// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { application, desktopTool } from "../lib/tool.js";

export default desktopTool("close_app", {
  description:
    "Request that the specified Mac application quits. This may close all its windows. Only use when requested.",
  inputSchema: z.object({ app: application }),
});
