const MAX_COMPACTION_SUMMARY_RESERVE_TOKENS = 6_000;
const COMPACTION_SUMMARY_FRAMING_TOKENS = 256;
const DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT = 95;

export interface ModelContextLimits {
  contextWindow: number;
  maxOutputTokens: number;
  autoCompactTokenLimit?: number;
  effectiveContextWindowPercent?: number;
}

export interface ContextWindowPlan {
  inputCapacity: number;
  compactAt: number;
  summaryMaxTokens: number;
  recentTailTokens: number;
}

export interface ContextWindowTokenStatus {
  activeContextTokens: number;
  autoCompactScopeTokens: number;
  autoCompactScopeLimit: number;
  fullContextWindowLimit: number;
  baseWindowTokensRemaining: number;
  fullContextWindowLimitReached: boolean;
  tokenLimitReached: boolean;
}

function autoCompactTokenLimit(limits: ModelContextLimits) {
  const contextLimit = Math.floor((limits.contextWindow * 9) / 10);
  return Math.min(limits.autoCompactTokenLimit ?? contextLimit, contextLimit);
}

function usableContextWindow(limits: ModelContextLimits) {
  return Math.floor(
    (limits.contextWindow * (limits.effectiveContextWindowPercent ?? DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT)) / 100,
  );
}

/** Resolves the one context contract used by journal projection and every
 * in-turn model sample. Provider input and output ceilings stay independent. */
export function resolveContextWindow(limits: ModelContextLimits): ContextWindowPlan {
  // Ported from Codex ModelInfo::{usable_context_window,auto_compact_token_limit}.
  // The output ceiling is independent; the model-owned effective percentage
  // reserves request/output headroom inside the advertised context window.
  const inputCapacity = Math.max(1, usableContextWindow(limits));
  const compactAt = Math.max(1, Math.min(autoCompactTokenLimit(limits), inputCapacity));
  const summaryReserve = Math.min(
    MAX_COMPACTION_SUMMARY_RESERVE_TOKENS,
    compactAt,
    Math.max(512, Math.floor(compactAt / 2)),
  );
  return {
    inputCapacity,
    compactAt,
    summaryMaxTokens: Math.max(1, summaryReserve - COMPACTION_SUMMARY_FRAMING_TOKENS),
    recentTailTokens: compactAt - summaryReserve,
  };
}

/** Total-scope port of Codex core/session/context_window.rs.
 *
 * The caller owns active-context accounting. This function owns only window
 * policy, including the independent 90% auto-compact and 95% hard limits.
 */
export function contextWindowTokenStatus(
  activeContextTokens: number,
  limits: ModelContextLimits,
): ContextWindowTokenStatus {
  const autoCompactScopeTokens = Math.max(0, activeContextTokens);
  const autoCompactScopeLimit = Math.max(1, autoCompactTokenLimit(limits));
  const fullContextWindowLimit = Math.max(1, usableContextWindow(limits));
  const fullContextWindowLimitReached = activeContextTokens >= fullContextWindowLimit;
  const tokenLimitReached = activeContextTokens >= autoCompactScopeLimit || fullContextWindowLimitReached;
  return {
    activeContextTokens,
    autoCompactScopeTokens,
    autoCompactScopeLimit,
    fullContextWindowLimit,
    baseWindowTokensRemaining: Math.max(
      0,
      Math.min(autoCompactScopeLimit - autoCompactScopeTokens, fullContextWindowLimit - activeContextTokens),
    ),
    fullContextWindowLimitReached,
    tokenLimitReached,
  };
}

export function shouldResetStoredResponseLineage(
  inputTokens: number | null | undefined,
  limits: ModelContextLimits,
): boolean {
  return inputTokens == null || contextWindowTokenStatus(inputTokens, limits).tokenLimitReached;
}
