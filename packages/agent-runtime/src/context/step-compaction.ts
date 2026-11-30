import type { ModelMessage } from "ai";

import { estimateModelContextTokens, resolveActiveContextTokens } from "./active-context.js";
import { contextWindowTokenStatus, resolveContextWindow, type ModelContextLimits } from "./budget.js";
import type { ContextCompactionEvent } from "./compaction.js";
import { escapeXmlText } from "./instructions/xml.js";
import { truncateTextToTokenBudget } from "./token-estimate.js";
import { retainUserText, runtimeContextMessage, userTextBudget } from "./user-retention.js";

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
  stepBoundary?: (messages: ModelMessage[], keep: number) => number;
  onReplacement?: (retainedUser: ModelMessage | undefined) => Promise<void>;
  previousActiveContextTokens?: number;
  unreportedTokens?: number;
  activeContextTokens?: number;
  compactRemote?: (prefix: ModelMessage[]) => Promise<ModelMessage>;
  summarize: (prefix: string[]) => Promise<string>;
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
  let keep = messages.length;
  let tokens = 0;
  const retentionBudget = userTextBudget(window.recentTailTokens);
  const userInputs = messages.filter((message) => input.userInputs.has(message));
  const reserve = retainUserText(userInputs, userInputs.length, retentionBudget).tokens;
  const budget = window.recentTailTokens - reserve;
  while (keep > 0 && tokens + sizes[keep - 1]! <= budget) tokens += sizes[--keep]!;
  // A confirmed provider sample can reveal context that the portable projection
  // cannot attribute. Roll at least one old item while keeping the newest live.
  if (!keep && messages.length > 1) keep = 1;
  // A tool result cannot be replayed without its assistant invocation.
  while (messages[keep]?.role === "tool") keep++;
  if (!keep) return messages;
  keep = input.stepBoundary?.(messages, keep) ?? keep;
  keep = Math.min(keep, messages.length - (input.protectedTailLength ?? 0));
  if (!keep) {
    if (estimated > window.inputCapacity) throw new Error("steering messages exceed model input window");
    return messages;
  }
  input.onCompaction?.({ state: "started", phase: "step" });
  const prefix = messages.slice(0, keep);
  const tail = messages.slice(keep);
  tokens = estimateModelContextTokens(tail);
  const latestUser = userInputs.at(-1);
  let retainedUser: ModelMessage | undefined;
  let room = Math.min(retentionBudget, window.recentTailTokens - tokens);
  const latestUserTokens = latestUser ? estimateModelContextTokens([latestUser]) : 0;
  if (latestUser && !tail.includes(latestUser) && latestUserTokens <= room) {
    retainedUser = latestUser;
    room -= latestUserTokens;
    tail.unshift(latestUser);
  }
  const retained = retainUserText(userInputs, userInputs.length, room, new Set(tail));
  const compacted: ModelMessage = input.compactRemote
    ? await input.compactRemote(prefix)
    : runtimeContextMessage(
        `<compacted_history>\n${escapeXmlText(
          truncateTextToTokenBudget(await input.summarize(prefix.map(serialize)), window.summaryMaxTokens),
        )}\n</compacted_history>`,
      );
  const replacement = [...retained.selected, compacted, ...tail];
  if (estimateModelContextTokens(replacement) > window.inputCapacity) {
    throw new Error("compacted history exceeds model input window");
  }
  await input.onReplacement?.(retainedUser);
  for (const message of retained.selected) input.userInputs.add(message);
  input.onCompaction?.({ state: "completed", phase: "step" });
  return replacement;
}
