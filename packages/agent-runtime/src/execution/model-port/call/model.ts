import { isStepCount, wrapLanguageModel, type ToolSet } from "ai";

import type { ModelRequest } from "./request.js";

/** One model request, with no executable callbacks on local tools. */
export function modelRequest({ model, tools, middleware, instructions, activeTools, toolOrder }: ModelRequest) {
  if (middleware && typeof model === "string") throw new Error("Model middleware requires a resolved language model");
  return {
    model: middleware && typeof model !== "string" ? wrapLanguageModel({ model, middleware: [...middleware] }) : model,
    tools: withoutLocalExecutors(tools),
    instructions,
    activeTools,
    toolOrder,
    stopWhen: isStepCount(1),
    maxRetries: 0,
  };
}

function withoutLocalExecutors(tools: ToolSet): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      if (definition === undefined) return [name, definition];
      const {
        execute: _execute,
        contextSchema: _contextSchema,
        needsApproval: _needsApproval,
        onInputStart: _onInputStart,
        onInputDelta: _onInputDelta,
        onInputAvailable: _onInputAvailable,
        ...protocol
      } = definition;
      return [name, protocol];
    }),
  ) as ToolSet;
}
