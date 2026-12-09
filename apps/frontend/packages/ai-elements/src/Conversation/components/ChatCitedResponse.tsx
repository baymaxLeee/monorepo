import { InlineCitation, Sources, type SourceItem } from "@repo/ai-elements";
import { MessageResponse } from "@repo/ai-elements/message-response";
import { isPublicHttpUrl } from "@repo/shared";
import type { Citation } from "ai";
import { createContext, useContext, type ComponentProps, type ReactNode } from "react";

import { workspaceFileDisplayPath } from "../lib/workspace-file-path";
import { ChatFileTag } from "./ChatFileTag";

type CitationContextValue = {
  citations: Citation[];
  sources: SourceItem[];
  resolveSourceHref?: (source: SourceItem) => string | undefined;
  resolveSourceAction?: (source: SourceItem) => (() => Promise<void>) | undefined;
  onOpenWorkspaceFile?: (path: string) => void;
  workspaceRoot?: string;
};

const CitationContext = createContext<CitationContextValue>({ citations: [], sources: [] });

function sourceId(source: SourceItem): string | undefined {
  const value = source as Record<string, unknown>;
  return typeof value.sourceId === "string" ? value.sourceId : typeof value.id === "string" ? value.id : undefined;
}

function citationSource(citation: Citation): SourceItem {
  const source = citation.source;
  return source.sourceType === "url"
    ? {
        type: "source-url",
        sourceId: source.id,
        url: source.url,
        title: source.title,
        providerMetadata: source.providerMetadata,
      }
    : {
        type: "source-document",
        sourceId: source.id,
        mediaType: source.mediaType,
        title: source.title,
        filename: source.filename,
        providerMetadata: source.providerMetadata,
      };
}

function listedCitationIndex(citation: Citation, sources: SourceItem[]) {
  const evidence = citation.source;
  return sources.findIndex(
    (source) =>
      sourceId(source) === evidence.id ||
      (evidence.sourceType === "url" && "url" in source && source.url === evidence.url),
  );
}

function CitationLink({
  href,
  children,
  node,
}: {
  href?: string;
  children?: ReactNode;
  node?: { properties: Record<string, unknown> };
}) {
  const { citations, sources, resolveSourceHref, resolveSourceAction, onOpenWorkspaceFile, workspaceRoot } =
    useContext(CitationContext);
  // Match explicit links to native evidence without changing Streamdown's renderer
  // identity when text chunks or late source parts arrive.
  const index = citations.length
    ? -1
    : sources.findIndex((source) => {
        const value = source as Record<string, unknown>;
        return value.url === href && href && isPublicHttpUrl(href);
      });
  const file = onOpenWorkspaceFile ? workspaceFileFromHref(href, node?.properties.dataAbsoluteFilePath === true) : null;
  return index >= 0 ? (
    <InlineCitation
      source={sources[index]}
      resolvedHref={resolveSourceHref?.(sources[index])}
      onOpen={resolveSourceAction?.(sources[index])}
      index={index + 1}
    >
      {children}
    </InlineCitation>
  ) : file ? (
    <ChatFileTag
      filename={file.filename}
      title={file.filename + file.location}
      displayPath={workspaceFileDisplayPath(workspaceRoot, file.path) + file.location}
      onOpen={() => onOpenWorkspaceFile?.(file.path)}
    />
  ) : (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

function workspaceFileFromHref(href: string | undefined, absolute: boolean) {
  if (!href) return null;
  try {
    const url = new URL(href, "https://workspace.invalid");
    if (url.origin !== "https://workspace.invalid" || url.search || url.hash) return null;
    const pathname = absolute ? url.pathname : url.pathname.slice(1);
    const location = pathname.match(/:\d+(?::\d+)?$/u)?.[0] ?? "";
    const path = decodeURIComponent(pathname.slice(0, pathname.length - location.length));
    const filename = path.split("/").at(-1);
    return filename && !path.split("/").includes("..") ? { path, filename, location } : null;
  } catch {
    return null;
  }
}

function CitationMarker({
  node,
  ...props
}: ComponentProps<"sup"> & { node?: { properties?: Record<string, unknown> } }) {
  const { citations, sources, resolveSourceHref, resolveSourceAction } = useContext(CitationContext);
  const rawIndex = (props as Record<string, unknown>)["data-citation-index"] ?? node?.properties?.dataCitationIndex;
  const citationIndex = typeof rawIndex === "number" ? rawIndex : Number(rawIndex);
  const citation = Number.isInteger(citationIndex) ? citations[citationIndex] : undefined;
  if (!citation) return <sup {...props} />;

  const listedSourceIndex = listedCitationIndex(citation, sources);
  const source = sources[listedSourceIndex] ?? citationSource(citation);
  return (
    <InlineCitation
      source={source}
      resolvedHref={resolveSourceHref?.(source)}
      onOpen={resolveSourceAction?.(source)}
      index={listedSourceIndex >= 0 ? listedSourceIndex + 1 : citationIndex + 1}
      aria-label={`引用：${citation.source.title}`}
    />
  );
}

const citationComponents = { a: CitationLink, sup: CitationMarker };

export function ChatCitedResponse({
  text,
  streaming,
  sources,
  citations = [],
  resolveSourceHref,
  resolveSourceAction,
  onOpenWorkspaceFile,
  workspaceRoot,
}: {
  text: string;
  streaming: boolean;
  sources: SourceItem[];
  citations?: Citation[];
  resolveSourceHref?: (source: SourceItem) => string | undefined;
  resolveSourceAction?: (source: SourceItem) => (() => Promise<void>) | undefined;
  onOpenWorkspaceFile?: (path: string) => void;
  workspaceRoot?: string;
}) {
  const unpositionedCitations = citations.filter(
    (citation) =>
      citation.startIndex === undefined ||
      citation.endIndex === undefined ||
      citation.startIndex < 0 ||
      citation.endIndex <= citation.startIndex ||
      citation.endIndex > text.length,
  );
  return (
    <CitationContext
      value={{ citations, sources, resolveSourceHref, resolveSourceAction, onOpenWorkspaceFile, workspaceRoot }}
    >
      <MessageResponse isAnimating={streaming} components={citationComponents} citations={citations}>
        {text}
      </MessageResponse>
      {unpositionedCitations.length ? (
        <span className="mt-1 flex flex-wrap gap-1" aria-label="此文本的引用">
          {unpositionedCitations.map((citation) => {
            const citationIndex = citations.indexOf(citation);
            const listedSourceIndex = listedCitationIndex(citation, sources);
            const source = sources[listedSourceIndex] ?? citationSource(citation);
            return (
              <InlineCitation
                key={`${citation.source.id}-${citationIndex}`}
                source={source}
                resolvedHref={resolveSourceHref?.(source)}
                onOpen={resolveSourceAction?.(source)}
                index={listedSourceIndex >= 0 ? listedSourceIndex + 1 : citationIndex + 1}
                aria-label={`引用：${citation.source.title}`}
              />
            );
          })}
        </span>
      ) : null}
    </CitationContext>
  );
}

export { Sources };
