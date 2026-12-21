import { DownloadError } from "@ai-sdk/provider-utils";
import { createWebFetchTool } from "@ai-sdk/tool-web-fetch";
import {
  webSearchInputSchema,
  webSearchOutputSchema,
  type WebSearchInput,
  type WebSearchOutput,
} from "@repo/platform-client/contracts";
import {
  defineAgentTool,
  transformToolPreservingCaller,
  toolCompleted,
  toolFailed,
  type ToolIssue,
} from "@repo/runtime-core";
import { tool, type ToolSet } from "ai";
import { createGuardedFetch, GuardedFetchErrorCode, isGuardedFetchError } from "guarded-fetch";
export {
  webSearchInputSchema,
  webSearchOutputSchema,
  type WebSearchInput,
  type WebSearchOutput,
} from "@repo/platform-client/contracts";
export const CODE_MODE_WEB_BATCH_EXAMPLE = `const searches = await Promise.all([
  tools.web_search({ query: "first focused query", max_results: 5 }),
  tools.web_search({ query: "second focused query", max_results: 5 }),
]);
const urls = [...new Set(searches.flatMap(result =>
  result.status === "completed" ? result.data.results.map(item => item.url) : []
))].slice(0, 8);
const pages = await Promise.all(urls.map(url => tools.web_fetch({ url })));
return pages.flatMap(result =>
  result.status === "completed" && result.data.type === "document"
    ? [{ url: result.data.finalUrl, title: result.data.title, excerpt: result.data.content.slice(0, 500) }]
    : []
);`;

type WebFetchError = { type: "error"; errorCode: string; message: string; statusCode?: number };

export function webFetchIssue(result: WebFetchError): ToolIssue {
  if (result.errorCode === "http_error" && result.statusCode === 429) {
    return { code: "PROVIDER_RATE_LIMITED", message: result.message, retryable: true, source: "web-fetch" };
  }
  if (
    result.errorCode === "http_error" &&
    result.statusCode != null &&
    (result.statusCode === 408 || result.statusCode === 409 || result.statusCode >= 500)
  ) {
    return { code: "SERVICE_UNAVAILABLE", message: result.message, retryable: true, source: "web-fetch" };
  }
  if (result.errorCode === "http_error" && (result.statusCode === 401 || result.statusCode === 403)) {
    return { code: "SERVICE_PERMISSION_DENIED", message: result.message, retryable: false, source: "web-fetch" };
  }
  if (result.errorCode === "network_error" || (result.statusCode != null && result.statusCode >= 500)) {
    return { code: "SERVICE_UNAVAILABLE", message: result.message, retryable: true, source: "web-fetch" };
  }
  return { code: result.errorCode, message: result.message, retryable: false, source: "web-fetch" };
}

const readPolicy = {
  capability: "search" as const,
  effect: "read" as const,
  trust: "open-world" as const,
  execution: "inline" as const,
};

export function createWebSearchManifest(
  search: (input: WebSearchInput, options: { abortSignal?: AbortSignal }) => Promise<WebSearchOutput>,
) {
  return defineAgentTool(
    "web_search",
    tool({
      description:
        "Run one focused public-web query and return titled sources with URLs. Use directly for one query. For two or more independent queries or programmatic aggregation, use code_mode.",
      inputSchema: webSearchInputSchema,
      outputSchema: webSearchOutputSchema,
      execute: search,
    }),
    { ...readPolicy, callableByCodeMode: true, sourceProjection: { kind: "url-results" } },
    { summary: "Search current and public web sources.", parallelizable: true },
  );
}

export function createWebFetchManifest(resources: AsyncDisposableStack) {
  const transport = resources.adopt(createGuardedFetch(), (transport) => transport.close());
  const base = createWebFetchTool({
    fetch: async (input, init) => {
      try {
        return await transport(input, init);
      } catch (error) {
        // The SDK recognizes DownloadError as a blocked destination and skips network retries.
        const cause = error instanceof Error ? error.cause : undefined;
        if (isGuardedFetchError(cause) && cause.code === GuardedFetchErrorCode.HOSTNAME_UNSAFE) {
          throw new DownloadError({ url: input instanceof Request ? input.url : String(input), cause });
        }
        throw error;
      }
    },
    // Use the SDK's maximum timer delay (~24.9 days) so ordinary requests run until the caller cancels.
    timeout: 2_147_483_647,
  });
  const described = transformToolPreservingCaller(
    base,
    (definition) =>
      ({
        ...definition,
        description:
          "Read one known public URL and return its main content as Markdown or text. Use web_search to discover sources and code_mode for multi-page aggregation.",
      }) as ToolSet[string],
  );
  return defineAgentTool(
    "web_fetch",
    {
      ...described,
      execute: async (input, options) => {
        const result = await base.execute(input, options);
        options.abortSignal?.throwIfAborted();
        if (!("type" in result)) throw new Error("Web Fetch returned an unexpected streaming result.");
        if (result.type !== "error") return toolCompleted(result);
        const issue = webFetchIssue(result);
        if (issue.retryable) throw issue;
        return toolFailed(issue);
      },
    },
    { ...readPolicy, callableByCodeMode: true, sourceProjection: { kind: "fetched-page" } },
    { summary: "Read a public web page or text URL as Markdown.", parallelizable: true },
  );
}
