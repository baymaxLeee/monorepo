import type { WebSearchInput, WebSearchOutput } from "@repo/platform-client/contracts";

import { AppError } from "./errors.js";

export interface SearchProvider {
  name: string;
  search(input: WebSearchInput, signal: AbortSignal): Promise<WebSearchOutput>;
}

// Leave headroom for the gateway's 60 s request deadline.
const providerTimeoutMs = 20_000;
const searchTimeoutMs = 40_000;

export async function webSearch(
  providers: readonly SearchProvider[],
  input: WebSearchInput,
  caller: AbortSignal,
): Promise<WebSearchOutput> {
  caller.throwIfAborted();
  if (!providers.length) throw new AppError("未配置搜索服务", 503, "WEB_SEARCH_NOT_CONFIGURED");
  const total = AbortSignal.any([caller, AbortSignal.timeout(searchTimeoutMs)]);
  const failures: Record<string, string> = {};
  for (const [index, provider] of providers.entries()) {
    if (total.aborted) break;
    const signal = AbortSignal.any([total, AbortSignal.timeout(providerTimeoutMs)]);
    try {
      const result = await provider.search(input, signal);
      signal.throwIfAborted();
      if (result.results.length || index === providers.length - 1) return result;
    } catch {
      caller.throwIfAborted();
      failures[provider.name] = signal.aborted ? "timeout" : "failed";
    }
  }
  if (total.aborted || Object.values(failures).every((reason) => reason === "timeout")) {
    throw new AppError("搜索服务超时", 504, "WEB_SEARCH_TIMEOUT", failures);
  }
  throw new AppError("搜索服务暂不可用", 502, "WEB_SEARCH_PROVIDERS_FAILED", failures);
}
