import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createResponsesModel, quotaFailure } from "@repo/platform-client";
import {
  classifyModelNetworkFailure,
  modelProviderFailure,
  modelTransportFailure,
  requestTooLarge,
} from "@repo/runtime-core";

import type { InferenceConfig } from "../../contracts/inference.generated";

export type ModelCallInput = InferenceConfig & { options: LanguageModelV4CallOptions };
export type ModelCall = (
  input: ModelCallInput,
  signal?: AbortSignal,
) => Promise<ReadableStream<LanguageModelV4StreamPart>>;

export function localModel(config: InferenceConfig, call: ModelCall): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "platform",
    modelId: config.model,
    supportedUrls: {},
    doGenerate: () => {
      throw new Error("本地模型使用流式推理");
    },
    async doStream(options) {
      const stream = await call(
        { ...config, options: { ...options, maxOutputTokens: options.maxOutputTokens ?? config.maxOutputTokens } },
        options.abortSignal,
      );
      return {
        stream: stream.pipeThrough(
          new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
            transform(part, controller) {
              if (part.type === "raw" || part.type === "response-metadata") return;
              if (
                part.type === "error" ||
                (part.type === "finish" && part.finishReason.unified === "interrupted") ||
                ("providerExecuted" in part && part.providerExecuted)
              ) {
                const failure =
                  part.type === "error"
                    ? part.error
                    : modelTransportFailure(part.type === "finish" ? "incomplete_stream" : null);
                controller.enqueue({
                  type: "error",
                  error:
                    failure instanceof Error
                      ? failure
                      : Object.assign(
                          new Error(
                            typeof failure === "object" && failure && "message" in failure
                              ? String(failure.message)
                              : "模型请求失败",
                          ),
                          failure,
                        ),
                });
                controller.terminate();
                return;
              }
              const { providerMetadata: _metadata, ...safe } = part as LanguageModelV4StreamPart & {
                providerMetadata?: unknown;
              };
              controller.enqueue(safe);
            },
          }),
        ),
      };
    },
  };
}

export function platformModelCall(
  send: (providerId: string, binding: string, body: string, signal?: AbortSignal) => Promise<Response>,
): ModelCall {
  return async ({ providerId, binding, model, reasoningEffort, options }, signal) => {
    // The SDK builds the Responses request. The host selects the only allowed destination and supplies credentials.
    const sdk = createResponsesModel(
      { id: providerId, model, baseUrl: "https://platform.invalid", accessToken: "unused" },
      async (_, init) => {
        if (typeof init?.body !== "string") throw new Error("无效的模型请求");
        const response = await send(providerId, binding, init.body, signal);
        if (response.status === 413) {
          await response.body?.cancel();
          throw Object.assign(new Error(requestTooLarge.message), requestTooLarge);
        }
        if (!response.ok) {
          const quota = quotaFailure(
            await response
              .clone()
              .json()
              .catch(() => null),
          );
          if (quota) {
            await response.body?.cancel();
            throw Object.assign(new Error(quota.message), quota, { retryable: false });
          }
        }
        return response;
      },
      { store: false, parallelToolCalls: true, reasoningEffort },
    );
    try {
      const result = await sdk.doStream({
        ...options,
        providerOptions: undefined,
        includeRawChunks: false,
        abortSignal: signal,
      });
      // SDK validation failures can contain the complete malformed event. Only
      // transport classifications may leave the model boundary.
      return result.stream.pipeThrough(
        new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          transform(part, controller) {
            if (part.type !== "error") {
              controller.enqueue(part);
              return;
            }
            const safe =
              modelProviderFailure(part.error) ?? modelTransportFailure(classifyModelNetworkFailure(part.error));
            controller.enqueue({ type: "error", error: Object.assign(new Error(safe.message), safe) });
            controller.terminate();
          },
        }),
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && "code" in error && "retryable" in error) throw error;
      const safe = modelProviderFailure(error) ?? modelTransportFailure(classifyModelNetworkFailure(error));
      throw Object.assign(new Error(safe.message), safe);
    }
  };
}
