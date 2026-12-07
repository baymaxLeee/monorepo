import { DownloadError } from "@ai-sdk/provider-utils";
import { createWebFetchTool } from "@ai-sdk/tool-web-fetch";
import { tool, type ToolSet } from "ai";
import { createGuardedFetch, GuardedFetchErrorCode, isGuardedFetchError } from "guarded-fetch";
import { z } from "zod";

import { defineAgentTool, transformToolPreservingCaller } from "../core/manifest.js";
import { toolCompleted, toolFailed, type ToolIssue } from "../core/outcome.js";

export const webSearchInputSchema = z.object({
  query: z.string().min(1).max(2_000).describe("Focused natural-language search query."),
  max_results: z.number().int().min(1).max(8).default(5).describe("Maximum sources to return."),
  category: z.enum(["news", "research_paper"]).optional(),
  time_range: z.enum(["day", "week", "month", "year"]).optional(),
  start_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  end_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export const webSearchOutputSchema = z.object({
  query: z.string(),
  untrusted: z.literal(true),
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      published_date: z.string().nullable(),
      score: z.number().nullable(),
    }),
  ),
});
export type WebSearchInput = z.infer<typeof webSearchInputSchema>;
export type WebSearchOutput = z.infer<typeof webSearchOutputSchema>;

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
