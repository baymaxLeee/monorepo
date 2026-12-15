import { createHash } from "node:crypto";

import type { LanguageModelV4, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { APICallError } from "@ai-sdk/provider";
import { gatewayFetch } from "@backend/platform-node/provider-url";
import { quotaFailure, createResponsesModel, type ReasoningEffort } from "@repo/platform-client";
import { remoteCheckpointSchema, type RemoteCompactionAdapter, type StoredModelContinuation } from "@repo/runtime-core";
import { streamText, wrapLanguageModel } from "ai";

export const JSON_OBJECT_MODE_INSTRUCTION =
  "Return your entire response as a single JSON object that matches the required schema.";

export interface LanguageProviderSnapshot {
  id: string;
  model: string;
  baseUrl: string;
  accessToken: string;
  contextWindow: number;
  maxOutputTokens: number;
}

export type { ReasoningEffort } from "@repo/platform-client";
async function secureProviderRequest(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  return await gatewayFetch(input, init);
}

function normalizeOpenAIBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/, "");
    for (const suffix of ["/responses"] as const) {
      if (!pathname.endsWith(suffix)) {
        continue;
      }
      url.pathname = pathname.slice(0, -suffix.length) || "/";
      return url.toString().replace(/\/+$/, "");
    }
    if (!pathname || pathname === "/") {
      url.pathname = "/v1";
      return url.toString().replace(/\/+$/, "");
    }
  } catch {
    return trimmed;
  }
  return trimmed;
}

async function normalizeResponsesJson(response: Response): Promise<Response> {
  if (!response.headers.get("content-type")?.includes("application/json")) {
    return response;
  }
  const body = (await response.json()) as unknown;
  if (!body || typeof body !== "object") {
    return new Response(JSON.stringify(body), response);
  }
  const output = (body as { output?: unknown }).output;
  if (Array.isArray(output)) {
    for (const item of output) {
      if (
        item &&
        typeof item === "object" &&
        (item as { type?: unknown }).type === "function_call" &&
        typeof (item as { arguments?: unknown }).arguments !== "string"
      ) {
        (item as { arguments: string }).arguments = "";
      }
      if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "message") {
        continue;
      }
      const content = (item as { content?: unknown }).content;
      if (!Array.isArray(content)) {
        continue;
      }
      for (const part of content) {
        if (part && typeof part === "object" && (part as { type?: unknown }).type === "output_text") {
          const text = part as { annotations?: unknown };
          if (!Array.isArray(text.annotations)) {
            text.annotations = [];
          }
        }
      }
    }
  }
  return new Response(JSON.stringify(body), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function createResponsesFetch(): typeof fetch {
  return async (input, init) => {
    if (typeof init?.body !== "string") {
      return secureProviderRequest(input, init);
    }
    const url = input instanceof Request ? input.url : input.toString();
    if (!url.endsWith("/responses")) {
      return secureProviderRequest(input, init);
    }
    const body = JSON.parse(init.body) as Record<string, unknown>;
    delete body.context_management;
    const response = await secureProviderRequest(input, { ...init, body: JSON.stringify(body) });
    if (!response.ok) {
      const responseBody = await response.clone().text();
      let problem: unknown;
      try {
        problem = JSON.parse(responseBody);
      } catch {
        problem = null;
      }
      const quota = quotaFailure(problem);
      if (quota) {
        throw Object.assign(
          new APICallError({
            message: quota.message,
            url,
            requestBodyValues: body,
            statusCode: response.status,
            responseHeaders: Object.fromEntries(response.headers.entries()),
            responseBody,
            data: problem,
            isRetryable: false,
          }),
          { code: quota.code },
        );
      }
    }
    return response.headers.get("content-type")?.includes("text/event-stream")
      ? response
      : normalizeResponsesJson(response);
  };
}

function storedContinuationPrompt(
  prompt: LanguageModelV4CallOptions["prompt"],
): LanguageModelV4CallOptions["prompt"] | null {
  let assistant = prompt.length - 1;
  while (assistant >= 0 && prompt[assistant]?.role !== "assistant") assistant--;
  if (assistant < 0) return null;
  const suffix = prompt.slice(assistant + 1);
  if (suffix.length === 0 || suffix.some((message) => message.role !== "user" && message.role !== "tool")) return null;
  return [...prompt.filter((message) => message.role === "system"), ...suffix];
}

const STORED_RESPONSES_PROTOCOL_REVISION = "stored-responses-v2";

export function storedResponseContinuationBinding(provider: LanguageProviderSnapshot): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        STORED_RESPONSES_PROTOCOL_REVISION,
        provider.id,
        provider.model,
        normalizeOpenAIBaseUrl(provider.baseUrl),
      ]),
    )
    .digest("hex");
}

function createArkStoredContinuation(provider: LanguageProviderSnapshot): StoredModelContinuation {
  return {
    binding: storedResponseContinuationBinding(provider),
    prepareStatelessCall(params) {
      return {
        ...params,
        providerOptions: {
          ...params.providerOptions,
          openai: { ...params.providerOptions?.openai, store: false },
        },
      };
    },
    prepareCall(params, previousResponseId) {
      const prompt = storedContinuationPrompt(params.prompt);
      if (!prompt) return { mode: "full", reason: "input_not_incremental" };
      return {
        mode: "incremental",
        params: {
          ...params,
          prompt,
          providerOptions: {
            ...params.providerOptions,
            openai: { ...params.providerOptions?.openai, previousResponseId },
          },
        },
      };
    },
    responseId(event) {
      const metadata = event.providerMetadata as { openai?: { responseId?: unknown } } | undefined;
      return typeof metadata?.openai?.responseId === "string"
        ? metadata.openai.responseId
        : typeof event.response.id === "string"
          ? event.response.id
          : null;
    },
  };
}

export function isArkStoredResponseReference(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const candidate = part as { type?: unknown; kind?: unknown };
  return candidate.type === "custom" && candidate.kind === "openai.compaction";
}

function createOpenAICompaction(model: LanguageModelV4, binding: string): RemoteCompactionAdapter {
  return {
    binding,
    message(checkpoint) {
      const { itemId, encryptedContent } = checkpoint;
      return {
        role: "assistant",
        content: [
          {
            type: "custom",
            kind: "openai.compaction",
            providerOptions: { openai: { type: "compaction", itemId, encryptedContent } },
          },
        ],
      };
    },
    async compact(input) {
      let streamError: unknown;
      const result = streamText({
        onError({ error }) {
          streamError ??= error;
        },
        model: input.retry ? wrapLanguageModel({ model, middleware: input.retry.middleware }) : model,
        messages: input.messages,
        instructions: input.instructions,
        tools:
          input.tools &&
          Object.fromEntries(
            Object.entries(input.tools).map(([name, definition]) => [
              name,
              {
                ...definition,
                execute: undefined,
                onInputStart: undefined,
                onInputDelta: undefined,
                onInputAvailable: undefined,
                needsApproval: undefined,
              },
            ]),
          ),
        toolChoice: "none",
        providerOptions: { openai: { store: false, compactionTrigger: true } },
        maxRetries: 0,
        abortSignal: input.signal,
      });
      const [content, usage] = await Promise.all([result.content, result.usage]).catch((error) => {
        throw streamError ?? error;
      });
      if (streamError !== undefined) throw streamError;
      const items = content.filter((part) => part.type === "custom" && part.kind === "openai.compaction");
      if (items.length !== 1 || items[0]?.type !== "custom" || content.some((part) => part.type === "tool-call")) {
        throw new Error("Responses compaction did not return a single compaction item");
      }
      const metadata = items[0].providerMetadata?.openai;
      const state = remoteCheckpointSchema.parse({
        version: "responses-compaction-v2",
        binding,
        itemId: metadata?.itemId,
        encryptedContent: metadata?.encryptedContent,
      });
      return { state, usage };
    },
  };
}

export function createProviderModel(
  provider: LanguageProviderSnapshot,
  options: { parallelToolCalls?: boolean | null; reasoningEffort?: ReasoningEffort | null; store?: boolean } = {},
): LanguageModelV4 {
  return createResponsesModel(
    { ...provider, baseUrl: normalizeOpenAIBaseUrl(provider.baseUrl) },
    createResponsesFetch(),
    options,
  );
}

export function createProviderModelBinding(
  provider: LanguageProviderSnapshot,
  options: { parallelToolCalls?: boolean | null; reasoningEffort?: ReasoningEffort | null; store?: boolean } = {},
) {
  const model = createProviderModel(provider, options);
  const continuation = createArkStoredContinuation(provider);
  return {
    model,
    continuation,
    remoteCompaction:
      new URL(provider.baseUrl).origin === "https://api.openai.com"
        ? createOpenAICompaction(model, JSON.stringify([continuation.binding, "responses-compaction-v2"]))
        : undefined,
  };
}
