import { type WebSearchInput, type WebSearchOutput } from "@repo/platform-client/contracts";

import type { SearchProvider } from "../../application/web-search.js";

const EXA_CATEGORY: Record<NonNullable<WebSearchInput["category"]>, string> = {
  news: "news",
  research_paper: "research paper",
};

// Exa splits freshness across two independent levers: startPublishedDate biases
// WHICH results come back (by publish date), while maxAgeHours controls how
// stale the fetched page CONTENT may be before Exa livecrawls it. Recency intent
// needs both; an explicit historical range needs only the date filter.
const TIME_RANGE_HOURS: Record<NonNullable<WebSearchInput["time_range"]>, number> = {
  day: 24,
  week: 168,
  month: 744,
  year: 8760,
};

type WebSearchCompleted = WebSearchOutput;

interface ExaSearchResult {
  title?: string | null;
  url?: string;
  publishedDate?: string | null;
  summary?: string | null;
  text?: string | null;
  highlights?: string[];
  highlightScores?: number[];
}

interface TavilySearchResult {
  title?: string;
  url?: string;
  content?: string;
  published_date?: string | null;
  score?: number;
}

async function searchBody(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error("search provider request failed");
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 2 * 1024 * 1024) throw new Error("search response too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function startDateForRange(range: WebSearchInput["time_range"]): string | undefined {
  if (!range) {
    return undefined;
  }
  const date = new Date();
  const days = { day: 1, week: 7, month: 31, year: 366 }[range];
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString();
}

function startOfDayIso(date: string): string {
  return `${date}T00:00:00.000Z`;
}

function endOfDayIso(date: string): string {
  return `${date}T23:59:59.999Z`;
}

async function searchExa(
  apiKey: string,
  input: WebSearchInput,
  abortSignal?: AbortSignal,
): Promise<WebSearchCompleted> {
  const startPublishedDate = input.start_date ? startOfDayIso(input.start_date) : startDateForRange(input.time_range);

  // highlights are the token-efficient snippet Exa recommends for agents; the
  // heavier whole-page summary is only worth its extra cost/latency for research.
  const contents: Record<string, unknown> = { highlights: true };
  if (input.category === "research_paper") {
    contents.summary = true;
  }
  if (input.time_range) {
    contents.maxAgeHours = TIME_RANGE_HOURS[input.time_range];
  }

  const response = await fetch("https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify({
      query: input.query,
      numResults: input.max_results,
      type: "auto",
      ...(input.category ? { category: EXA_CATEGORY[input.category] } : {}),
      ...(startPublishedDate ? { startPublishedDate } : {}),
      ...(input.end_date ? { endPublishedDate: endOfDayIso(input.end_date) } : {}),
      contents,
    }),
    signal: abortSignal,
    redirect: "error",
  });
  const data = (await searchBody(response)) as { results?: ExaSearchResult[] };
  return {
    query: input.query,
    untrusted: true,
    results: (data.results ?? []).map((row) => ({
      title: row.title ?? "",
      url: row.url ?? "",
      snippet:
        row.highlights && row.highlights.length > 0 ? row.highlights.join(" … ") : (row.summary ?? row.text ?? ""),
      published_date: row.publishedDate ?? null,
      score: row.highlightScores?.[0] ?? null,
    })),
  };
}

async function searchTavily(
  apiKey: string,
  input: WebSearchInput,
  abortSignal?: AbortSignal,
): Promise<WebSearchCompleted> {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      query: input.query,
      max_results: input.max_results,
      search_depth: "advanced",
      include_answer: false,
      include_raw_content: false,
      topic: input.category === "news" ? "news" : "general",
      ...(input.time_range ? { time_range: input.time_range } : {}),
      ...(input.start_date ? { start_date: input.start_date } : {}),
      ...(input.end_date ? { end_date: input.end_date } : {}),
    }),
    signal: abortSignal,
    redirect: "error",
  });
  const data = (await searchBody(response)) as { results?: TavilySearchResult[] };
  return {
    query: input.query,
    untrusted: true,
    results: (data.results ?? []).map((row) => ({
      title: row.title ?? "",
      url: row.url ?? "",
      snippet: row.content ?? "",
      published_date: row.published_date ?? null,
      score: row.score ?? null,
    })),
  };
}

export function searchProviders({
  exaApiKey,
  tavilyApiKey,
}: {
  exaApiKey?: string;
  tavilyApiKey?: string;
}): SearchProvider[] {
  const providers: SearchProvider[] = [];
  if (exaApiKey) providers.push({ name: "exa", search: (input, signal) => searchExa(exaApiKey, input, signal) });
  if (tavilyApiKey)
    providers.push({ name: "tavily", search: (input, signal) => searchTavily(tavilyApiKey, input, signal) });
  return providers;
}
