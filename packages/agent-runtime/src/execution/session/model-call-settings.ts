import type { Context, ToolSet } from "@ai-sdk/provider-utils";
import type { LanguageModelMiddleware, Output, ToolLoopAgentSettings } from "ai";

/** Settings for exactly one provider ModelRun. Lifecycle settings are absent. */
export type ModelRunSettings<
  TTools extends ToolSet = ToolSet,
  TRuntimeContext extends Context = Context,
  TOutput extends Output.Output = never,
> = Omit<
  ToolLoopAgentSettings<never, TTools, TRuntimeContext, TOutput>,
  | "stopWhen"
  | "toolApproval"
  | "experimental_toolApprovalSecret"
  | "experimental_toolCallers"
  | "onToolExecutionStart"
  | "onToolExecutionEnd"
> & {
  /** Provider transport middleware, applied once outside the Agent settings. */
  readonly middleware?: LanguageModelMiddleware | readonly LanguageModelMiddleware[];
};
