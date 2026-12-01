import type { ModelMessage } from "ai";

import { estimateModelContextTokens, resolveActiveContextTokens } from "./active-context.js";
import { contextWindowTokenStatus, resolveContextWindow, type ModelContextLimits } from "./budget.js";
import type { ContextCompactionEvent } from "./compaction.js";
import { escapeXmlText } from "./instructions/xml.js";
import { truncateTextToTokenBudget } from "./token-estimate.js";
import { buildCompactionReplacement, runtimeContextMessage } from "./user-retention.js";

function serialize(message: ModelMessage) {
  return JSON.stringify(message, function (this: { type?: string }, key, value: unknown) {
    if (key === "providerOptions") return undefined;
    if (
      key === "image" ||
      (key === "data" && (this.type === "file" || this.type === "image" || value instanceof Uint8Array))
    )
      return "[media]";
    return value;
  });
}

export async function compactBeforeSampling(input: {
  messages: ModelMessage[];
  limits: ModelContextLimits;
  userInputs: WeakSet<ModelMessage>;
  protectedTailLength?: number;
  stepBoundary?: (messages: ModelMessage[], maximumPrefixLength: number) => number;
  onReplacement?: () => Promise<void>;
  previousActiveContextTokens?: number;
  unreportedTokens?: number;
  activeContextTokens?: number;
  compactRemote?: (prefix: ModelMessage[]) => Promise<ModelMessage>;
  summarize: (prefix: string[]) => Promise<string>;
  onContextUsage?: (activeContextTokens: number) => void | Promise<void>;
  onCompaction?: (event: ContextCompactionEvent) => void;
}): Promise<ModelMessage[]> {
  const { messages, limits } = input;
  const window = resolveContextWindow(limits);
  const sizes = messages.map((message) => estimateModelContextTokens([message]));
  const estimated = sizes.reduce((total, size) => total + size, 0);
  const activeContextTokens =
    input.activeContextTokens ??
    resolveActiveContextTokens({
      projectedTokens: estimated,
      confirmedTokens: input.previousActiveContextTokens,
      unreportedTokens: input.unreportedTokens,
    });
  if (!contextWindowTokenStatus(activeContextTokens, limits).tokenLimitReached) return messages;
  const maximumPrefixLength = Math.max(0, messages.length - (input.protectedTailLength ?? 0));
  const keep = Math.max(
    0,
    Math.min(input.stepBoundary?.(messages, maximumPrefixLength) ?? maximumPrefixLength, maximumPrefixLength),
  );
  if (!keep) {
    if (estimated > window.inputCapacity) throw new Error("steering messages exceed model input window");
    return messages;
  }
  input.onCompaction?.({ state: "started", phase: "step" });
  const prefix = messages.slice(0, keep);
  const tail = messages.slice(keep);
  const userInputs = prefix.filter((message) => input.userInputs.has(message));
  const compacted: ModelMessage = input.compactRemote
    ? await input.compactRemote(prefix)
    : runtimeContextMessage(
        `<compacted_history>\n${escapeXmlText(
          truncateTextToTokenBudget(await input.summarize(prefix.map(serialize)), window.summaryMaxTokens),
        )}\n</compacted_history>`,
      );
  const replacement = buildCompactionReplacement({
    history: userInputs,
    coveredThrough: userInputs.length,
    compacted,
    recent: tail,
    inputCapacity: window.inputCapacity,
    retainUsers: !input.compactRemote,
  });
  if (replacement.tokens > window.inputCapacity) {
    throw new Error("compacted history exceeds model input window");
  }
  await input.onReplacement?.();
  for (const message of replacement.retained.selected) input.userInputs.add(message);
  await input.onContextUsage?.(replacement.tokens);
  input.onCompaction?.({ state: "completed", phase: "step" });
  return replacement.messages;
}
