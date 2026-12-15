import { createOpenAI, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Middleware } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
export { quotaFailure } from "./quota.js";

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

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

export function createResponsesModel(
  provider: { id: string; model: string; baseUrl: string; accessToken: string },
  transport: typeof fetch,
  options: { parallelToolCalls?: boolean | null; reasoningEffort?: ReasoningEffort | null; store?: boolean } = {},
): LanguageModelV4 {
  const name = providerName(provider.id);
  const configured = providerOptions(options);
  const openai = createOpenAI({
    name,
    baseURL: provider.baseUrl,
    apiKey: provider.accessToken,
    fetch: async (input, init) => normalizeResponsesStream(await transport(input, init)),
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
