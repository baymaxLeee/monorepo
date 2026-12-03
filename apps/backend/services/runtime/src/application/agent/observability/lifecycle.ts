export interface UsageTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export const EMPTY_USAGE: UsageTokens = {
  inputTokens: null,
  outputTokens: null,
  cachedInputTokens: null,
  reasoningTokens: null,
  totalTokens: null,
};

function addToken(left: number | null, right: number | null): number | null {
  if (left == null && right == null) return null;
  return (left ?? 0) + (right ?? 0);
}

export function addUsage(left: UsageTokens, right: UsageTokens): UsageTokens {
  return {
    inputTokens: addToken(left.inputTokens, right.inputTokens),
    outputTokens: addToken(left.outputTokens, right.outputTokens),
    cachedInputTokens: addToken(left.cachedInputTokens, right.cachedInputTokens),
    reasoningTokens: addToken(left.reasoningTokens, right.reasoningTokens),
    totalTokens: addToken(left.totalTokens, right.totalTokens),
  };
}

/** Normalize provider usage for transport metadata only. Durable usage is
 * recorded by RuntimeSessionExecution with the owning ModelRun fact. */
export function extractUsageTokens(usage: unknown): UsageTokens {
  const source = usage && typeof usage === "object" ? (usage as Record<string, unknown>) : {};
  const inputDetails = source.inputTokenDetails as { cacheReadTokens?: unknown } | undefined;
  const outputDetails = source.outputTokenDetails as { reasoningTokens?: unknown } | undefined;
  const token = (value: unknown) => (typeof value === "number" ? value : null);
  return {
    inputTokens: token(source.inputTokens),
    outputTokens: token(source.outputTokens),
    cachedInputTokens: token(inputDetails?.cacheReadTokens),
    reasoningTokens: token(outputDetails?.reasoningTokens),
    totalTokens: token(source.totalTokens),
  };
}
