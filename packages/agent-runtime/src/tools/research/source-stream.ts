import { createHash } from "node:crypto";

import type { LanguageModelV4Source as Source } from "@ai-sdk/provider";
import { toUIMessageStream, type ToolSet, type UIMessage, type TextStreamPart } from "ai";

import { isToolOutcome } from "../core/outcome.js";
import type { ToolSourceProjection } from "../core/types.js";

export function sourceProjection(part: { toolMetadata?: unknown }): ToolSourceProjection | null {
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

export function toolSources(projection: ToolSourceProjection, output: unknown): Source[] {
  const outcome = isToolOutcome(output) ? output : null;
  if (!outcome || outcome.status !== "completed" || !outcome.data || typeof outcome.data !== "object") return [];
  const projected: Source[] = [];
  const payload =
    projection.kind === "document-results" ? (Reflect.get(outcome.data, "structuredContent") as unknown) : outcome.data;
  const results =
    payload && typeof payload === "object" && "results" in payload && Array.isArray(payload.results)
      ? payload.results
      : [];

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

/** Rebuild the same source parts from a settled journal Call that the live stream emitted. */
export function projectToolSources(toolMetadata: unknown, output: unknown): Source[] {
  const projection = sourceProjection({ toolMetadata });
  return projection === null ? [] : toolSources(projection, output);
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
