import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { streamText, type ModelMessage, type UIMessageChunk } from "ai";

import { estimateModelContextTokens } from "../../../context/active-context.js";
import { resolveContextWindow, type ModelContextLimits } from "../../../context/budget.js";
import { publishedFileContext, type PublishedFileReference } from "../../../context/environment.js";
import { estimateTextTokens } from "../../../context/token-estimate.js";
import { historyCallNames } from "../../../harness/execute-call.js";
import type { RuntimeModelRunResult } from "../../../harness/session-machine/runs.js";
import { normalizeProviderToolHistory } from "../../../shared/provider-tool-history.js";
import { clientContextIndex } from "../../step/prompt.js";
import { ModelRunPreview, type PublishModelFile } from "../stream/emission.js";
import { modelRequest } from "./model.js";
import type { ModelRequest } from "./request.js";
import { recordModelResult, type ModelStepEvent } from "./response.js";
import type { ModelStreamRetryPolicy } from "./retry.js";
import { uniqueCallIds } from "./unique-call-ids.js";

/** Keep the assistant call and its deferred provider result together. */
function callFraming(
  messages: ModelMessage[],
  instructions: string | undefined,
  awaitsProvider: boolean,
  note?: string,
) {
  if (note === undefined) return { instructions, messages };
  if (awaitsProvider) {
    return { instructions: [instructions, note].filter((part) => part !== undefined).join("\n\n"), messages };
  }
  return { instructions, messages: [...messages, { role: "user" as const, content: note }] };
}

export async function executeSessionModelRun(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly stepNumber: number;
  readonly inputTokens: number;
  readonly contextLimits: ModelContextLimits;
  readonly retry: ModelStreamRetryPolicy;
  readonly rootOnlyToolNames: readonly string[];
  readonly pendingProviderCallIds: ReadonlySet<string>;
  readonly takenCallIds: readonly string[];
  readonly modelRun: Omit<ModelRequest, "middleware" | "instructions"> & { readonly instructions?: string };
  readonly trailingUserNote?: string;
  readonly messages: ModelMessage[];
  readonly contextHints?: LanguageModelV4Prompt;
  readonly publishedFiles: readonly PublishedFileReference[];
  readonly signal: AbortSignal;
  publishChunk(chunk: UIMessageChunk): void;
  onOutput(chunk: UIMessageChunk): void;
  publishFile?: PublishModelFile;
}): Promise<RuntimeModelRunResult> {
  let step: ModelStepEvent | undefined;
  const request = modelRequest({
    ...input.modelRun,
    middleware: [
      uniqueCallIds(new Set([...input.takenCallIds, ...historyCallNames(input.messages).keys()])),
      {
        specificationVersion: "v4",
        transformParams: async ({ params }) => {
          const { prompt, tools, toolChoice, responseFormat, reasoning, temperature, topP } = params;
          const { contextWindow, maxOutputTokens } = input.contextLimits;
          const envelope = { tools, toolChoice, responseFormat, reasoning, temperature, topP, maxOutputTokens };
          const wireTokens = estimateModelContextTokens(prompt) + estimateTextTokens(JSON.stringify(envelope));
          // Account for the actual SDK envelope after history selection and any
          // compaction. Optional runtime hints must never force another compaction.
          const { compactAt } = resolveContextWindow(input.contextLimits);
          const used = Math.max(input.inputTokens, wireTokens);
          const note = publishedFileContext(input.publishedFiles, compactAt - used);
          const hints = note ? [note] : [];
          let available = compactAt - used - estimateModelContextTokens(hints);
          for (const hint of input.contextHints ?? []) {
            const cost = estimateModelContextTokens([hint]);
            if (cost > available) continue;
            hints.push(hint);
            available -= cost;
          }
          const framed = hints.length
            ? prompt.toSpliced(clientContextIndex(prompt, input.pendingProviderCallIds), 0, ...hints)
            : prompt;
          const remaining = contextWindow - used - estimateModelContextTokens(hints);
          if (remaining <= 0) throw Object.assign(new Error("模型上下文超出窗口"), { code: "context_length_exceeded" });
          return { ...params, prompt: framed, maxOutputTokens: Math.min(maxOutputTokens, remaining) };
        },
      },
      input.retry.middleware,
    ],
  });
  const providerExecutedOutcomeIds = new Set<string>();
  for (const message of input.messages) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    for (const part of message.content)
      if (part.type === "tool-result") providerExecutedOutcomeIds.add(part.toolCallId);
  }
  const provider = typeof input.modelRun.model === "string" ? input.modelRun.model : input.modelRun.model.provider;
  const normalized = normalizeProviderToolHistory({
    messages: input.messages,
    providerExecutedOutcomeIds,
    profile: { gateway: provider.startsWith("gateway"), provider: provider.split(".")[0]! },
  });
  let streamError: unknown;
  const result = streamText({
    ...request,
    onError({ error }) {
      // The Turn owns publication. The SDK default logger includes request data.
      streamError ??= error;
    },
    onStepEnd: (event) => {
      step = event;
    },
    ...callFraming(
      normalized.messages,
      input.modelRun.instructions,
      input.pendingProviderCallIds.size > 0,
      input.trailingUserNote,
    ),
    abortSignal: input.signal,
  });
  const preview = new ModelRunPreview(`${input.turnId}:model:${input.stepNumber}`, input.publishChunk, input.onOutput);
  await preview.publish(
    result.toUIMessageStream({
      sendStart: false,
      sendFinish: false,
      sendSources: true,
    }),
    input.signal,
    input.publishFile,
  );
  input.signal.throwIfAborted();
  if (step === undefined) {
    if (streamError !== undefined) throw streamError;
    throw new Error("single ModelRun ended without a provider step result");
  }
  return recordModelResult(
    input.sessionId,
    input.turnId,
    input.stepNumber,
    step,
    preview,
    request.tools,
    input.rootOnlyToolNames,
  );
}
