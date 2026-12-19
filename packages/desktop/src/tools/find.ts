// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { app, desktopTool, surface, windowId } from "../lib/tool.js";

/** Lets the agent find elements by role, name, value, or text without taking a full snapshot, returning matches with fresh refs. */
export default desktopTool("find", {
  description:
    "Find elements by role, name, value, or text without a full snapshot. Returns matches with fresh refs. Use when you know what the element is called.",
  inputSchema: z.object({
    app,
    windowId,
    surface,
    role: z.string().optional().describe("Accessibility role: button, textfield, checkbox, menuitem ..."),
    name: z.string().optional().describe("Accessible name or label."),
    value: z.string().optional().describe("Current value."),
    text: z.string().optional().describe("Text in the name, value, title, or description."),
    exact: z.boolean().optional().describe("Require exact (case-insensitive) matches."),
    root: z.string().optional().describe("Search only inside this ref's subtree."),
    first: z.boolean().optional().describe("Return only the first match."),
    limit: z.number().int().nonnegative().optional().describe("Return at most N matches (default 50)."),
  }),
});
