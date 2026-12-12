import { Tool, ToolContent, ToolHeader } from "@repo/ai-elements";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { BookOpenIcon, GlobeIcon } from "lucide-react";
import { z } from "zod";

import { parseToolOutcome, toolOutcomePayload } from "../lib/tool-outcome";
import { MCPToolProgress, readMCPProgress } from "./MCPToolProgress";

const searchPolicy = z.object({ sourceProjection: z.object({ kind: z.enum(["url-results", "document-results"]) }) });
export function searchResultKind(agent: unknown) {
  return searchPolicy.safeParse(agent).data?.sourceProjection.kind;
}

const searchInput = z.object({ query: z.string() });
const searchOutput = z.object({
  note: z.string().nullish(),
  results: z.array(
    z.object({
      title: z.string().nullish(),
      filename: z.string().optional(),
      url: z.string().optional(),
      snippet: z.string().optional(),
      content: z.string().optional(),
    }),
  ),
});
const documentSearchOutput = z.object({ structuredContent: searchOutput });

export function ChatSearchResults({
  part,
  kind,
}: {
  part: ToolUIPart | DynamicToolUIPart;
  kind: NonNullable<ReturnType<typeof searchResultKind>>;
}) {
  const documents = kind === "document-results";
  const query = searchInput.safeParse(part.input).data?.query;
  const outcome = parseToolOutcome(part.output);
  const progress = readMCPProgress(part, outcome);
  const data = outcome && toolOutcomePayload(outcome);
  const result = progress
    ? undefined
    : documents
      ? documentSearchOutput.safeParse(data).data?.structuredContent
      : searchOutput.safeParse(data).data;
  const error = part.errorText || (outcome?.ok === false && outcome.error.message);
  const title = documents ? "知识库检索" : "网页检索";
  const settled = part.state === "output-available" && !part.preliminary;
  const emptyText = result ? result.note || "没有找到相关结果。" : "没有可展示的结果。";
  return (
    <Tool defaultOpen={!!progress}>
      <ToolHeader
        type={part.type}
        title={query ? title + " · " + query : title}
        icon={documents ? <BookOpenIcon /> : <GlobeIcon />}
        state={error ? "output-error" : part.state}
        preliminary={part.state === "output-available" && part.preliminary}
        statusDetail={result ? " · " + result.results.length + " 条结果" : undefined}
      />
      <ToolContent>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {progress ? (
          <MCPToolProgress {...progress} />
        ) : result?.results.length ? (
          <ol className="divide-y divide-border">
            {result.results.map((hit, index) => (
              <li key={index} className="space-y-1 py-2">
                <p className="break-words text-sm font-medium text-foreground">
                  {hit.title || hit.filename || hit.url || "来源"}
                </p>
                <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-muted-foreground">
                  {hit.snippet || hit.content}
                </p>
              </li>
            ))}
          </ol>
        ) : (
          !error && <p className="text-sm text-muted-foreground">{settled ? emptyText : "正在检索…"}</p>
        )}
      </ToolContent>
    </Tool>
  );
}
