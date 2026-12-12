import type { ModelMessage, ToolModelMessage } from "ai";

export function normalizeProviderToolHistory(input: {
  readonly messages: readonly ModelMessage[];
  readonly providerExecutedOutcomeIds: ReadonlySet<string>;
  readonly profile?: { readonly gateway: boolean; readonly provider: string };
}): { readonly messages: ModelMessage[]; readonly outcomeEndsResponse: boolean } {
  if (input.providerExecutedOutcomeIds.size === 0) {
    return { messages: [...input.messages], outcomeEndsResponse: false };
  }

  const toolCallIdsToNormalize = findProviderToolCallsToNormalize(input);
  const normalized: ModelMessage[] = [];
  let lastOutcomePosition = -1;
  let lastTextPosition = -1;
  let position = 0;

  for (const message of input.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      normalized.push(message);
      if (message.role === "assistant" && typeof message.content === "string" && message.content.trim().length > 0) {
        lastTextPosition = position;
      }
      position += 1;
      continue;
    }

    let assistantContent: typeof message.content = [];
    let toolContent: ToolModelMessage["content"] = [];
    let afterProviderResult = false;
    let splitAfterProviderResult = input.profile?.gateway !== false;
    const localCallParts: typeof message.content = [];
    const splits = message.content.some(
      (part) => part.type === "tool-result" && toolCallIdsToNormalize.has(part.toolCallId),
    );

    const flushAssistant = (): void => {
      if (assistantContent.length === 0) return;
      normalized.push({ ...message, content: assistantContent });
      assistantContent = [];
    };
    const flushTool = (): void => {
      if (toolContent.length === 0) return;
      normalized.push({ role: "tool", content: toolContent });
      toolContent = [];
    };

    for (const part of message.content) {
      const isLocalCall =
        part.type === "tool-call" &&
        part.providerExecuted !== true &&
        !input.providerExecutedOutcomeIds.has(part.toolCallId);
      if (part.type === "tool-result" && toolCallIdsToNormalize.has(part.toolCallId)) {
        flushAssistant();
        toolContent.push(part);
      } else if (splits && isLocalCall) {
        localCallParts.push(part);
      } else {
        flushTool();
        if (splitAfterProviderResult && afterProviderResult && part.type !== "tool-result") {
          flushAssistant();
        }
        afterProviderResult = part.type === "tool-result";
        if (isLocalCall) splitAfterProviderResult = false;
        assistantContent.push(
          part.type === "tool-call" && toolCallIdsToNormalize.has(part.toolCallId)
            ? { ...part, providerExecuted: false }
            : part,
        );
      }

      if (part.type === "tool-result" && input.providerExecutedOutcomeIds.has(part.toolCallId)) {
        lastOutcomePosition = position;
      } else if (part.type === "text" && part.text.trim().length > 0) {
        lastTextPosition = position;
      }
      position += 1;
    }

    flushTool();
    assistantContent.push(...localCallParts);
    flushAssistant();
  }

  return {
    messages: normalized,
    outcomeEndsResponse: lastOutcomePosition >= 0 && lastOutcomePosition > lastTextPosition,
  };
}

function findProviderToolCallsToNormalize(input: {
  readonly messages: readonly ModelMessage[];
  readonly providerExecutedOutcomeIds: ReadonlySet<string>;
  readonly profile?: { readonly provider: string };
}): ReadonlySet<string> {
  const result = new Set<string>();
  const normalizeMixed = input.profile?.provider !== "anthropic";

  for (const message of input.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;

    const hasLocalToolCall =
      normalizeMixed &&
      message.content.some(
        (part) =>
          part.type === "tool-call" &&
          part.providerExecuted !== true &&
          !input.providerExecutedOutcomeIds.has(part.toolCallId),
      );

    // A deferred receipt can follow other Steps and human decisions. Only
    // split a mixed batch when the provider completed the call inline.
    const inlineResults = hasLocalToolCall
      ? new Set(message.content.flatMap((part) => (part.type === "tool-result" ? [part.toolCallId] : [])))
      : undefined;
    for (const part of message.content) {
      if (
        part.type === "tool-call" &&
        input.providerExecutedOutcomeIds.has(part.toolCallId) &&
        (part.providerExecuted !== true || inlineResults?.has(part.toolCallId))
      ) {
        result.add(part.toolCallId);
      }
    }
  }

  return result;
}
