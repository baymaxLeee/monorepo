import { createHash } from "node:crypto";

import { createOpenAI, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import type {
  ImageModelV4,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Middleware,
} from "@ai-sdk/provider";
import { APICallError } from "@ai-sdk/provider";
import {
  remoteCheckpointSchema,
  runtimeTokenUsage,
  type RemoteCompactionAdapter,
  type StoredModelContinuation,
} from "@repo/agent-runtime";
import { streamText, wrapLanguageModel } from "ai";

import { isUserTokenQuotaProblem } from "../../application/quota-errors.js";
import { gatewayFetch } from "./provider-url.js";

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

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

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

function providerName(providerId: string): string {
  return `capabilityProvider-${providerId}`;
}

function providerOptions(options: {
  parallelToolCalls?: boolean | null;
  reasoningEffort?: ReasoningEffort | null;
  store?: boolean;
}): OpenAIResponsesProviderOptions {
  return {
    parallelToolCalls: options.parallelToolCalls ?? undefined,
    reasoningEffort: options.reasoningEffort ?? undefined,
    forceReasoning: options.reasoningEffort != null ? true : undefined,
    store: options.store ?? true,
  };
}

function normalizeResponsesEventLine(line: string): string | null {
  if (!line.startsWith("data:")) {
    return line;
  }
  const payload = line.slice(5).trimStart();
  if (!payload.startsWith("{")) {
    return line;
  }
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return line;
  }
  if (
    event.type === "response.output_item.added" &&
    event.item &&
    typeof event.item === "object" &&
    (event.item as { type?: unknown }).type === "function_call" &&
    typeof (event.item as { arguments?: unknown }).arguments !== "string"
  ) {
    (event.item as { arguments: string }).arguments = "";
    return `data: ${JSON.stringify(event)}`;
  }
  if (
    (event.type === "response.content_part.added" || event.type === "response.content_part.done") &&
    event.part &&
    typeof event.part === "object" &&
    (event.part as { type?: unknown }).type === "reasoning_text"
  ) {
    return null;
  }
  if (event.type === "response.reasoning_text.delta") {
    event.type = "response.reasoning_summary_text.delta";
    event.summary_index = typeof event.content_index === "number" ? event.content_index : 0;
    delete event.content_index;
    return `data: ${JSON.stringify(event)}`;
  }
  if (event.type === "response.reasoning_text.done") {
    event.type = "response.reasoning_summary_part.done";
    event.summary_index = typeof event.content_index === "number" ? event.content_index : 0;
    event.part = { type: "summary_text", text: typeof event.text === "string" ? event.text : "" };
    delete event.content_index;
    delete event.text;
    return `data: ${JSON.stringify(event)}`;
  }
  return line;
}

function normalizeResponsesStream(response: Response): Response {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    return response;
  }
  let buffered = "";
  const stream = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(
      new TransformStream<string, string>({
        transform(chunk, controller) {
          buffered += chunk;
          const lines = buffered.split("\n");
          buffered = lines.pop() ?? "";
          for (const rawLine of lines) {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            const normalized = normalizeResponsesEventLine(line);
            if (normalized != null) {
              controller.enqueue(`${normalized}\n`);
            }
          }
        },
        flush(controller) {
          if (buffered) {
            const normalized = normalizeResponsesEventLine(buffered);
            if (normalized != null) {
              controller.enqueue(normalized);
            }
          }
        },
      }),
    )
    .pipeThrough(new TextEncoderStream());
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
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
      if (isUserTokenQuotaProblem(problem)) {
        throw new APICallError({
          message: "AI token quota exceeded",
          url,
          requestBodyValues: body,
          statusCode: response.status,
          responseHeaders: Object.fromEntries(response.headers.entries()),
          responseBody,
          data: problem,
          isRetryable: false,
        });
      }
    }
    return response.headers.get("content-type")?.includes("text/event-stream")
      ? normalizeResponsesStream(response)
      : normalizeResponsesJson(response);
  };
}

function prepareArkPrompt(
  prompt: LanguageModelV4CallOptions["prompt"],
  explicitInstructions: string | null | undefined,
): { prompt: LanguageModelV4CallOptions["prompt"]; instructions: string | undefined } {
  const systemInstructions: string[] = [];
  const input = prompt.filter((message) => {
    if (message.role !== "system") {
      return true;
    }
    systemInstructions.push(message.content);
    return false;
  });
  const instructions = [explicitInstructions, ...systemInstructions].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return { prompt: input, instructions: instructions.length > 0 ? instructions.join("\n\n") : undefined };
}

function materializeArkPrompt(prompt: LanguageModelV4CallOptions["prompt"]): LanguageModelV4CallOptions["prompt"] {
  return prompt.map((message) => {
    if (message.role !== "assistant") return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type === "custom") return part;
        const openaiOptions = part.providerOptions?.openai;
        if (!openaiOptions || !("itemId" in openaiOptions)) return part;
        const { itemId: _itemId, ...materializedOptions } = openaiOptions;
        return {
          ...part,
          providerOptions: {
            ...part.providerOptions,
            openai: materializedOptions,
          },
        };
      }),
    };
  });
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
    isMessage(message) {
      return (
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "custom" && part.kind === "openai.compaction")
      );
    },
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
      const result = streamText({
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
      const [content, usage] = await Promise.all([result.content, result.usage]);
      const consumed = runtimeTokenUsage(usage);
      input.onUsage?.(consumed);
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
      return { state, usage: consumed };
    },
  };
}

export function createProviderModel(
  provider: LanguageProviderSnapshot,
  options: { parallelToolCalls?: boolean | null; reasoningEffort?: ReasoningEffort | null; store?: boolean } = {},
): LanguageModelV4 {
  const name = providerName(provider.id);
  const configured = providerOptions(options);
  const openai = createOpenAI({
    name,
    baseURL: normalizeOpenAIBaseUrl(provider.baseUrl),
    apiKey: provider.accessToken,
    fetch: createResponsesFetch(),
  });
  const providerSettings: LanguageModelV4Middleware = {
    specificationVersion: "v4",
    transformParams: async ({ params }) => {
      const openaiOptions = {
        ...configured,
        ...params.providerOptions?.openai,
        store: params.providerOptions?.openai?.store === false || configured.store === false ? false : true,
      };
      openaiOptions.contextManagement = undefined;
      // Ark item references are valid only inside the stored response lineage
      // that created them. Once previous_response_id is unavailable, send the
      // materialized local journal instead of dangling provider references.
      const prompt =
        openaiOptions.previousResponseId || openaiOptions.store === false
          ? params.prompt
          : materializeArkPrompt(params.prompt);
      const arkPrompt = prepareArkPrompt(prompt, openaiOptions.instructions);
      openaiOptions.instructions = arkPrompt.instructions;
      return {
        ...params,
        prompt: arkPrompt.prompt,
        providerOptions: {
          ...params.providerOptions,
          openai: openaiOptions,
        },
      };
    },
  };
  return wrapLanguageModel({
    model: openai.responses(provider.model),
    middleware: providerSettings,
    providerId: name,
  });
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

export interface ImageProvider {
  id: string;
  model: string;
  baseUrl: string;
  accessToken: string;
}

export function createProviderImageModel(provider: ImageProvider): {
  model: ImageModelV4;
  providerOptionsKey: string;
} {
  const name = providerName(provider.id);
  const openai = createOpenAI({
    name,
    baseURL: normalizeOpenAIBaseUrl(provider.baseUrl),
    apiKey: provider.accessToken,
    fetch: gatewayFetch,
  });
  return { model: openai.imageModel(provider.model), providerOptionsKey: "openai" };
}
