// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { z } from "zod";

import { desktopTool } from "../lib/tool.js";

const TARGET_FLAG = { window: "window", text: "text", element: "element" } as const;

const inputSchema = z
  .object({
    condition: z
      .enum(["window", "text", "element", "menu", "menu_closed", "time"])
      .describe("time needs ms; window, text, and element need target; menu and menu_closed take neither."),
    target: z
      .string()
      .optional()
      .describe(
        "Required for window (a title or part of one), text (the text), and element (a ref). Not allowed otherwise.",
      ),
    ms: z
      .number()
      .int()
      .positive()
      .max(60_000)
      .optional()
      .describe("Required for time, and only for time: milliseconds to pause."),
    predicate: z
      .enum(["exists", "enabled", "visible", "actionable", "value"])
      .optional()
      .describe("For element: what to wait for (default exists)."),
    value: z.string().optional().describe("For element with predicate value: the expected value."),
    app: z.string().optional().describe("Scope the wait to this app."),
    timeout: z
      .number()
      .int()
      .positive()
      .max(120_000)
      .optional()
      .describe("Timeout for condition waits (default 30000)."),
  })
  .superRefine((input, ctx) => {
    const needsTarget = input.condition in TARGET_FLAG;
    const needsMs = input.condition === "time";
    if (needsTarget !== (input.target !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["target"],
        message: needsTarget
          ? `condition ${input.condition} needs target.`
          : `condition ${input.condition} takes no target.`,
      });
    }
    if (needsMs !== (input.ms !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["ms"],
        message: needsMs ? "condition time needs ms." : `condition ${input.condition} takes no ms.`,
      });
    }
    if ((input.predicate !== undefined || input.value !== undefined) && input.condition !== "element") {
      ctx.addIssue({
        code: "custom",
        path: [input.predicate !== undefined ? "predicate" : "value"],
        message: "predicate and value apply only to condition element.",
      });
    }
  });

/** Lets the agent wait for a window, text, or element to appear, for a menu to open or close, or for a fixed time. */
export default desktopTool("wait", {
  description:
    "Wait for a window, text, or element to appear, for a menu to open or close, or for a fixed time. Prefer a condition over a fixed time.",
  inputSchema,
});
