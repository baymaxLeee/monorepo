import type { LanguageModelUsage } from "ai";

import { usageOf } from "../../../harness/facts.js";
import type { Usage } from "../../../protocol/session-events/envelope.js";

export function runUsageOf(usage: LanguageModelUsage | undefined): Usage | undefined {
  if (usage === undefined) return undefined;
  return usageOf({
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
    cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens,
    reasoningTokens: usage.outputTokenDetails?.reasoningTokens,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
  });
}
