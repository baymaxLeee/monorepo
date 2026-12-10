import type { ModelMessage, UIMessageChunk } from "ai";

import { estimateModelContextTokens } from "../../context/active-context.js";
import type { ModelContextLimits } from "../../context/budget.js";
import { estimateTextTokens } from "../../context/token-estimate.js";
import type { ModelStreamRetryPolicy } from "../../model/retry.js";
import type { RuntimeModelRunResult } from "../../session/execution.js";
import { ModelRunPreview } from "../session-ui-messages.js";
import { createModelRun } from "./model-call.js";
import { recordModelResult, type ModelStepEvent } from "./model-result.js";

type ModelRun = ReturnType<typeof createModelRun>;
type ModelRunStream = Awaited<ReturnType<ModelRun["stream"]>>;

export async function executeSessionModelRun(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly stepNumber: number;
  readonly inputTokens: number;
  readonly contextLimits: ModelContextLimits;
  readonly retry: ModelStreamRetryPolicy;
  readonly rootOnlyToolNames: readonly string[];
  readonly modelRun: Omit<Parameters<typeof createModelRun>[0], "onStepEnd" | "middleware" | "maxOutputTokens">;
  readonly messages: ModelMessage[];
  readonly signal: AbortSignal;
  readonly experimentalSandbox?: Parameters<ModelRun["stream"]>[0]["experimental_sandbox"];
  publishChunk(chunk: UIMessageChunk): void;
  onOutput(chunk: UIMessageChunk): void;
  publish(input: {
    readonly result: ModelRunStream;
    readonly preview: ModelRunPreview;
    readonly tools: ModelRun["tools"];
    captureError(error: unknown): void;
  }): Promise<void>;
  onModelEnd?(event: ModelStepEvent): void | Promise<void>;
}): Promise<RuntimeModelRunResult> {
  let step: ModelStepEvent | undefined;
  const agent = createModelRun({
    ...input.modelRun,
    middleware: [
      {
        specificationVersion: "v4",
        transformParams: async ({ params }) => {
          const { prompt, tools, toolChoice, responseFormat, reasoning, temperature, topP } = params;
          const { contextWindow, maxOutputTokens } = input.contextLimits;
          const envelope = { tools, toolChoice, responseFormat, reasoning, temperature, topP, maxOutputTokens };
          const wireTokens = estimateModelContextTokens(prompt) + estimateTextTokens(JSON.stringify(envelope));
          const remaining = contextWindow - Math.max(input.inputTokens, wireTokens);
          if (remaining <= 0) throw Object.assign(new Error("模型上下文超出窗口"), { code: "context_length_exceeded" });
          return { ...params, maxOutputTokens: Math.min(maxOutputTokens, remaining) };
        },
      },
      input.retry.middleware,
    ],
    onStepEnd: (event) => {
      step = event;
    },
  });
  const result = await agent.stream({
    messages: input.messages,
    abortSignal: input.signal,
    ...(input.experimentalSandbox ? { experimental_sandbox: input.experimentalSandbox } : {}),
  });
  const preview = new ModelRunPreview(`${input.turnId}:model:${input.stepNumber}`, input.publishChunk, input.onOutput);
  let capturedStreamError = false;
  let streamError: unknown;
  await input.publish({
    result,
    preview,
    tools: agent.tools,
    captureError(error) {
      capturedStreamError = true;
      streamError = error;
    },
  });
  if (step === undefined) {
    if (capturedStreamError) throw streamError;
    throw new Error("single ModelRun ended without a provider step result");
  }
  await input.onModelEnd?.(step);
  return recordModelResult(
    input.sessionId,
    input.turnId,
    input.stepNumber,
    step,
    preview,
    agent.tools,
    input.rootOnlyToolNames,
  );
}
