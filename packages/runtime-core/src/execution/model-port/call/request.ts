import type { LanguageModelMiddleware, streamText, ToolSet } from "ai";

type StreamOptions = Parameters<typeof streamText<ToolSet>>[0];

/** The host never configures a tool loop, stop condition or retry count. */
export type ModelRequest = Pick<StreamOptions, "model" | "instructions" | "activeTools" | "toolOrder"> & {
  readonly tools: ToolSet;
  readonly middleware?: readonly LanguageModelMiddleware[];
};
