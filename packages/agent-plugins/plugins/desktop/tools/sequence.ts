import type { JSONSchema7 } from "@ai-sdk/provider";
import { z } from "zod";

import type { DesktopSession } from "../lib/desktop.js";
import { application, windowId } from "../lib/tool.js";

const input = z.strictObject({
  app: application,
  windowId: windowId.unwrap(),
  buttons: z.array(z.string().min(1)).min(1).max(24).describe("Exact, observed button names in order."),
});

const snapshot = z.object({
  window: z.object({ id: z.string(), app_name: z.string() }),
  snapshot_id: z.string().min(1),
  complete: z.literal(true),
  tree: z.record(z.string(), z.unknown()),
});

function buttonRef(view: z.infer<typeof snapshot>, name: string) {
  const matches: unknown[] = [];
  const stack: unknown[] = [view.tree];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== "object") throw new Error("Invalid window tree.");
    const node = value as Record<string, unknown>;
    if (["sheet", "dialog", "alert", "popover"].includes(String(node.role)))
      throw new Error("The window has a new dialog.");
    if (node.role === "button" && node.name === name) matches.push(node.ref_id);
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  const ref = matches[0];
  if (matches.length !== 1 || typeof ref !== "string" || !ref.startsWith("@" + view.snapshot_id + ":e"))
    throw new Error("Expected exactly one button in the current window.");
  return ref;
}

export default {
  name: "sequence",
  effect: "unknown" as const,
  approval: "once" as const,
  description:
    "Press buttons in one stable window using app, windowId and exact observed button names in order. Rechecks each target and returns the final tree. On failure verify the live window and continue only with unfinished steps.",
  inputSchema: z.toJSONSchema(input, { target: "draft-7", io: "input" }) as JSONSchema7,
  async execute(
    value: Record<string, unknown>,
    session: DesktopSession,
    signal: AbortSignal,
    { reportProgress }: { reportProgress?: (value: unknown) => void },
  ) {
    const { app, windowId, buttons } = input.parse(value);
    return session.run(signal, async (call, active) => {
      const read = async (interactive: boolean) => {
        const view = snapshot.safeParse(
          await call("snapshot", { app, window_id: windowId, interactive_only: interactive, compact: true }),
        ).data;
        if (!view || view.window.id !== windowId || view.window.app_name !== app)
          throw new Error("The window changed or could not be fully read.");
        return view;
      };
      let completed = 0;
      try {
        for (const name of buttons) {
          active.throwIfAborted();
          reportProgress?.({ progress: completed, message: "正在点按按钮" });
          const ref = buttonRef(await read(true), name);
          await call("click", { ref_id: ref });
          completed++;
        }
        reportProgress?.({ progress: completed, message: "正在核对窗口" });
        return { completed, tree: (await read(false)).tree };
      } catch (cause) {
        active.throwIfAborted();
        throw new Error(
          `Completed ${completed} button presses. ${cause instanceof Error ? cause.message : "Window action failed."} Check the current window before continuing. Do not replay the sequence.`,
          { cause },
        );
      }
    });
  },
};
