import type { Context, ToolSet } from "@ai-sdk/provider-utils";
import { ToolLoopAgent, isStepCount, wrapLanguageModel, type Output, type ToolLoopAgentSettings } from "ai";

import type { ModelRunSettings } from "./model-call-settings.js";

/**
 * Builds the AI SDK adapter for one and only one ModelRun. The Runtime kernel,
 * never AI SDK, owns subsequent Calls and the decision to sample again.
 */
export function createModelRun<
  TTools extends ToolSet = ToolSet,
  TRuntimeContext extends Context = Context,
  TOutput extends Output.Output = never,
>(settings: ModelRunSettings<TTools, TRuntimeContext, TOutput>) {
  const { middleware, model, ...agentSettings } = settings;
  if (middleware !== undefined && typeof model === "string") {
    throw new Error("Model middleware requires a resolved language model, not a registry id");
  }
  const tools = withoutLocalExecutors(settings.tools) as TTools;
  const singleRun = {
    ...agentSettings,
    model:
      middleware === undefined || typeof model === "string"
        ? model
        : wrapLanguageModel({ model, middleware: [...(Array.isArray(middleware) ? middleware : [middleware])] }),
    tools,
    stopWhen: isStepCount(1),
  } as ToolLoopAgentSettings<never, TTools, TRuntimeContext, TOutput>;
  return new ToolLoopAgent(singleRun);
}

function withoutLocalExecutors<TTools extends ToolSet>(tools: TTools | undefined): TTools | undefined {
  if (tools === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      if (definition === undefined) return [name, definition];
      const {
        execute: _execute,
        needsApproval: _needsApproval,
        onInputStart: _onInputStart,
        onInputDelta: _onInputDelta,
        onInputAvailable: _onInputAvailable,
        ...protocol
      } = definition;
      return [name, protocol];
    }),
  ) as TTools;
}
