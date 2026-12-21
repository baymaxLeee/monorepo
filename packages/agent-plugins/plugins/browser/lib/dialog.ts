import type { JSONSchema7 } from "@ai-sdk/provider";

import type { BrowserToolContext } from "./browser.js";
import { ConditionError } from "./condition.js";

// Never expose the default value of a prompt or allow a program to answer one.
async function status(ctx: BrowserToolContext) {
  const { hasDialog, type, message } = await ctx.call("agent_browser_dialog_status", {}, ctx.abortSignal);
  if (hasDialog === false) return { hasDialog: false as const };
  if (hasDialog !== true || typeof type !== "string" || typeof message !== "string")
    throw new ConditionError("Invalid dialog status. Stop this branch.");
  return { hasDialog: true as const, type, message };
}

export const dialogStatus = {
  name: "dialog_status",
  core: false,
  effect: "read" as const,
  description: "Check for a pending native JavaScript dialog in a temporary browser.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false } satisfies JSONSchema7,
  invoke: (_input: Record<string, unknown>, ctx: BrowserToolContext) => status(ctx),
};

export const respondDialog = {
  name: "respond_dialog",
  core: false,
  effect: "unknown" as const,
  description:
    "Respond to a matching native confirmation in an authorized temporary test. Check the exact message first.",
  inputSchema: {
    type: "object",
    properties: { message: { type: "string", minLength: 1 }, accept: { type: "boolean" } },
    required: ["message", "accept"],
    additionalProperties: false,
  } satisfies JSONSchema7,
  async invoke(input: Record<string, unknown>, ctx: BrowserToolContext) {
    const current = await status(ctx);
    if (!current.hasDialog || current.type !== "confirm" || current.message !== input.message)
      throw new ConditionError("Expected the exact pending confirmation. Check tools.dialog_status() before acting.");
    const action = input.accept ? "agent_browser_dialog_accept" : "agent_browser_dialog_dismiss";
    const { handled, accepted } = await ctx.call(action, {}, ctx.abortSignal);
    if (handled !== true || accepted !== input.accept)
      throw new ConditionError("Uncertain confirmation result. Check the current state without repeating the action.");
    return { accepted };
  },
};
