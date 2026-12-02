export interface ProviderTokenBudget {
  context_window_k: number;
  max_output_tokens_k: number;
}

/** Bootstrapped Ark inference budgets, expressed as 1K = 1024 tokens. */
export const CHAT_MODEL_TOKEN_BUDGETS: Record<string, ProviderTokenBudget> = {
  "deepseek-v4-1-flash-261017": { context_window_k: 300, max_output_tokens_k: 128 },
  "doubao-seed-evolving": { context_window_k: 300, max_output_tokens_k: 128 },
  "kimi-k3-1-pro-261024": { context_window_k: 300, max_output_tokens_k: 128 },
  "glm-5-4-261123": { context_window_k: 300, max_output_tokens_k: 128 },
};

export const CHAT_TOKEN_BUDGET_FALLBACK: ProviderTokenBudget = {
  context_window_k: 300,
  max_output_tokens_k: 128,
};

export function resolveChatTokenBudget(model: string): ProviderTokenBudget {
  const normalized = model.trim().toLowerCase();
  if (!normalized) {
    return CHAT_TOKEN_BUDGET_FALLBACK;
  }
  const exact = CHAT_MODEL_TOKEN_BUDGETS[normalized];
  if (exact) {
    return exact;
  }
  for (const [key, budget] of Object.entries(CHAT_MODEL_TOKEN_BUDGETS)) {
    if (normalized.includes(key)) {
      return budget;
    }
  }
  return CHAT_TOKEN_BUDGET_FALLBACK;
}
