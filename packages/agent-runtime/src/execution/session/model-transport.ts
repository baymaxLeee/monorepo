import type { ModelMessage, UIMessageChunk } from "ai";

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
  readonly modelRun: Omit<Parameters<typeof createModelRun>[0], "onStepEnd">;
  readonly messages: ModelMessage[];
  readonly signal: AbortSignal;
  readonly experimentalSandbox?: Parameters<ModelRun["stream"]>[0]["experimental_sandbox"];
  publishChunk(chunk: UIMessageChunk): void;
  onOutput(chunk: UIMessageChunk): void;
  publish(input: {
    readonly result: ModelRunStream;
    readonly preview: ModelRunPreview;
    readonly tools: ModelRun["tools"];
  }): Promise<void>;
  onModelEnd?(event: ModelStepEvent): void | Promise<void>;
}): Promise<RuntimeModelRunResult> {
  let step: ModelStepEvent | undefined;
  const agent = createModelRun({
    ...input.modelRun,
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
  await input.publish({ result, preview, tools: agent.tools });
  if (step === undefined) throw new Error("single ModelRun ended without a provider step result");
  await input.onModelEnd?.(step);
  return recordModelResult(input.sessionId, input.turnId, input.stepNumber, step, preview, agent.tools);
}
