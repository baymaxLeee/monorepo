import { createHash } from "node:crypto";

import type { LanguageModelV4Source as Source } from "@ai-sdk/provider";
import { getToolName, isToolUIPart, toUIMessageStream, type ToolSet, type UIMessage, type TextStreamPart } from "ai";

import { isToolOutcome } from "../core/outcome.js";
import type { ToolSourceProjection } from "../core/types.js";

function sourceProjection(part: { toolMetadata?: unknown }): ToolSourceProjection | null {
  if (!part.toolMetadata || typeof part.toolMetadata !== "object" || Array.isArray(part.toolMetadata)) return null;
  const agent = (part.toolMetadata as Record<string, unknown>).agent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return null;
  const projection = (agent as Record<string, unknown>).sourceProjection;
  if (!projection || typeof projection !== "object" || Array.isArray(projection)) return null;
  const candidate = projection as Record<string, unknown>;
  if (candidate.kind === "url-results" || candidate.kind === "fetched-page") return { kind: candidate.kind };
  if (candidate.kind === "document-results" && typeof candidate.resolver === "string" && candidate.resolver) {
    return { kind: "document-results", resolver: candidate.resolver };
  }
  return null;
}

function toolSources(projection: ToolSourceProjection, output: unknown): Source[] {
  const outcome = isToolOutcome(output) ? output : null;
  if (!outcome || outcome.status !== "completed" || !outcome.data || typeof outcome.data !== "object") return [];
  const projected: Source[] = [];
  const results = "results" in outcome.data && Array.isArray(outcome.data.results) ? outcome.data.results : [];

  if (projection.kind !== "document-results") {
    let pages = results;
    if (projection.kind === "fetched-page") {
      const page = outcome.data;
      if (!("type" in page && page.type === "document" && "finalUrl" in page)) return [];
      pages = [{ url: page.finalUrl, title: "title" in page ? page.title : undefined }];
    }
    for (const item of pages) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.url !== "string") continue;
      let url: URL;
      try {
        url = new URL(row.url);
      } catch {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      const sourceId = `web-${createHash("sha256").update(url.href).digest("hex").slice(0, 20)}`;

      projected.push({
        type: "source",
        sourceType: "url",
        id: sourceId,
        url: url.href,
        ...(typeof row.title === "string" && row.title ? { title: row.title } : {}),
      });
    }
  } else {
    for (const item of results) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.document_id !== "string") continue;

      projected.push({
        type: "source",
        sourceType: "document",
        id: row.document_id,
        mediaType: typeof row.media_type === "string" ? row.media_type : "application/octet-stream",
        title: typeof row.title === "string" && row.title ? row.title : "Knowledge source",
        ...(typeof row.filename === "string" && row.filename ? { filename: row.filename } : {}),
        providerMetadata: { chat: { resolver: projection.resolver } },
      });
    }
  }

  return projected;
}

// Earlier Desktop journals contain the completed tool outcome, but no source parts.
export function restoreToolSources(message: UIMessage): UIMessage {
  if (message.role !== "assistant") return message;
  const ids = new Set(
    message.parts.flatMap((part) =>
      part.type === "source-url" || part.type === "source-document" ? [part.sourceId] : [],
    ),
  );
  const restored: UIMessage["parts"] = [];
  for (const part of message.parts) {
    if (!isToolUIPart(part) || part.state !== "output-available" || part.preliminary) continue;
    const agent = part.toolMetadata?.agent;
    // web_fetch did not declare its projection before source parts were journaled.
    const oldFetch =
      getToolName(part) === "web_fetch" &&
      agent &&
      typeof agent === "object" &&
      !Array.isArray(agent) &&
      "source" in agent &&
      agent.source === "builtin";
    const projection = sourceProjection(part) ?? (oldFetch ? { kind: "fetched-page" as const } : null);
    if (!projection) continue;
    for (const source of toolSources(projection, part.output)) {
      if (ids.has(source.id)) continue;
      ids.add(source.id);
      if (source.sourceType === "url") {
        restored.push({ type: "source-url", sourceId: source.id, url: source.url, title: source.title });
      } else {
        restored.push({
          type: "source-document",
          sourceId: source.id,
          title: source.title,
          filename: source.filename,
          mediaType: source.mediaType,
          providerMetadata: source.providerMetadata,
        });
      }
    }
  }
  return restored.length ? { ...message, parts: [...message.parts, ...restored] } : message;
}

export function toAgentUIMessageStream<T extends ToolSet, M extends UIMessage = UIMessage>(
  options: Parameters<typeof toUIMessageStream<T, M>>[0],
) {
  const last = options.originalMessages?.at(-1);
  const ids = new Set(
    last?.role === "assistant"
      ? last.parts.flatMap((part) =>
          part.type === "source-url" || part.type === "source-document" ? [part.sourceId] : [],
        )
      : [],
  );
  const projections = new Map<string, ToolSourceProjection>();
  const stream = options.stream.pipeThrough(
    new TransformStream<TextStreamPart<T>, TextStreamPart<T>>({
      transform(part, controller) {
        controller.enqueue(part);
        if (part.type === "source") ids.add(part.id);
        if (part.type === "tool-call") {
          const projection = sourceProjection(part);
          if (projection) projections.set(part.toolCallId, projection);
        }
        if (part.type !== "tool-result" || part.preliminary) return;
        const projection = sourceProjection(part) ?? projections.get(part.toolCallId);
        if (!projection) return;
        for (const source of toolSources(projection, part.output)) {
          if (ids.has(source.id)) continue;
          ids.add(source.id);
          controller.enqueue(source);
        }
      },
    }),
  );
  return toUIMessageStream<T, M>({ ...options, stream, sendSources: true });
}
