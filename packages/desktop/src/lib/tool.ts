// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import type { JSONSchema7 } from "@ai-sdk/provider";
import { z } from "zod";

import type { DesktopSession } from "./desktop.js";
import { screenshotModelOutput } from "./screenshot.js";

// The native status check returns only platform and permission flags. Other tools
// may disclose private Mac data or change the foreground application.
/** Keep the reviewed schema even when the CLI advertises extra options. */
export function desktopTool(
  name: string,
  spec: {
    description: string;
    inputSchema: z.ZodObject;
    deferred?: boolean;
  },
) {
  const schema = spec.inputSchema.strict();
  return {
    name,
    description: spec.description,
    inputSchema: z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as JSONSchema7,
    deferred: spec.deferred,
    effect: name === "status" ? ("read" as const) : ("unknown" as const),
    async execute(input: Record<string, unknown>, session: DesktopSession, signal: AbortSignal) {
      return session.call(name, commandArguments(name, schema.parse(input)), signal);
    },
    ...(name === "screenshot" ? { uiKind: "artifact" as const, toModelOutput: screenshotModelOutput } : {}),
  };
}

/** Map the extension's model-facing fields to the native server's argument names. */
function commandArguments(name: string, input: Record<string, unknown>) {
  if (name === "hover") {
    const target = String(input.target);
    return target.startsWith("@") ? { ref_id: target } : { xy: target };
  }
  if (name === "drag") {
    const from = String(input.from),
      to = String(input.to);
    return {
      [from.startsWith("@") ? "from" : "from_xy"]: from,
      [to.startsWith("@") ? "to" : "to_xy"]: to,
    };
  }
  if (name === "mouse_wheel") {
    const { xy, ...rest } = input;
    const [x, y] = String(xy).split(",").map(Number);
    return { ...rest, x, y };
  }
  if (name === "wait") {
    const { condition, target, ...options } = input;
    return condition === "time" ? options : { ...options, [String(condition)]: target ?? true };
  }
  if (name === "find" && input.first) delete input.limit;
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key === "ref" ? "ref_id" : key.replace(/[A-Z]/gu, (c) => "_" + c.toLowerCase()),
      value,
    ]),
  );
}

export const ref = z
  .string()
  .describe(
    'Qualified element ref from the latest snapshot or find, like "@s8f3k2p9:e12". Refs expire when the UI changes.',
  );

const XY = /^-?\d+,-?\d+$/;

export const xy = z
  .string()
  .regex(XY, 'Screen coordinates as "x,y", such as "640,400".')
  .describe('Screen coordinates as "x,y", such as "640,400".');

export const point = z
  .string()
  .refine((value) => value.startsWith("@") || XY.test(value), {
    message: 'Expected an element ref like "@s8f3k2p9:e12" or screen coordinates as "x,y".',
  })
  .describe('An element ref like "@s8f3k2p9:e12", or screen coordinates as "x,y".');

export const timeoutMs = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .describe("Maximum wait in milliseconds for the ref to resolve and become actionable (default 5000).");

export const application = z
  .string()
  .trim()
  .min(1)
  .refine((value) => /^(?![-.])[^/\\:\p{Cc}]+$/u.test(value), "Use a Mac app name or bundle identifier.")
  .describe("Exact running application name from launch or list_apps. Use windowId when possible.");
export const app = application.optional();

export const windowId = z
  .string()
  .trim()
  .min(1)
  .optional()
  .describe("Window id from launch (window.id) or list_windows. Use it when an app has several windows.");

export const surface = z
  .enum(["window", "focused", "menu", "menubar", "sheet", "popover", "alert"])
  .optional()
  .describe("Surface to read instead of the main window, such as an open menu or dialog.");

/** Tools that act on one ref and take only an optional timeout. */
export function refAction(command: string, description: string, options: { deferred?: boolean } = {}) {
  return desktopTool(command.replaceAll("-", "_"), {
    description,
    inputSchema: z.object({ ref, timeoutMs }),
    deferred: options.deferred,
  });
}

/** Tools that act on one app window, selected by app name or window id. */
export function windowAction(command: string, description: string) {
  return desktopTool(command.replaceAll("-", "_"), {
    description,
    inputSchema: z.object({ app, windowId }),
    deferred: true,
  });
}
