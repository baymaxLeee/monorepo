import { InlineCitation, Sources, type SourceItem } from "@repo/ai-elements";
import { MessageResponse } from "@repo/ai-elements/message-response";
import { isPublicHttpUrl } from "@repo/shared";
import { replaceEqualDeep } from "@tanstack/react-query";
import type { Citation } from "ai";
import { createContext, useContext, useRef, type ComponentProps, type ReactNode } from "react";
import { defaultComponents, type ExtraProps } from "streamdown";

import { FileLink } from "../../FileTag";
import {
  conversationRehypePlugins,
  fileRemendOptions,
  type MarkdownFileReference,
} from "../lib/markdown-file-references";
import { resolveFileReference } from "../lib/message-files";
import { reportImages } from "../lib/report-images";
import { workspaceFileDisplayPath } from "../lib/workspace-file-path";
import { PublishedFileLink, type FileActions } from "./ChatFileLink";
import { useStreamingText } from "./useStreamingText";

type CitationContextValue = FileActions & {
  citations: Citation[];
  sources: SourceItem[];
  resolveSourceHref?: (source: SourceItem) => string | undefined;
  resolveSourceAction?: (source: SourceItem) => (() => Promise<void>) | undefined;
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

function CitationLink({ href, children }: { href?: string; children?: ReactNode }) {
  const { citations, sources, resolveSourceHref, resolveSourceAction } = useContext(CitationContext);
  // Match explicit links to native evidence without changing Streamdown's renderer
  // identity when text chunks or late source parts arrive.
  const index = citations.length
    ? -1
    : sources.findIndex((source) => {
        const value = source as Record<string, unknown>;
        return value.url === href && href && isPublicHttpUrl(href);
      });
  return index >= 0 ? (
    <InlineCitation
      source={sources[index]}
      resolvedHref={resolveSourceHref?.(sources[index])}
      onOpen={resolveSourceAction?.(sources[index])}
      index={index + 1}
    >
      {children}
    </InlineCitation>
  ) : (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-link underline-offset-4 hover:underline focus-visible:underline"
    >
      {children}
    </a>
  );
}

function FileReference({ reference, children }: { reference: MarkdownFileReference; children?: ReactNode }) {
  const actions = useContext(CitationContext);
  const match = resolveFileReference(reference, actions.files, actions.workspaceRoot);
  if (!match) return children;
  if (match.file) return <PublishedFileLink file={match.file} label={reference.label} actions={actions} />;
  const { onOpenWorkspaceFile, workspaceRoot } = actions;
  if (!onOpenWorkspaceFile) return children;
  const { target, filename, location } = match;
  return (
    <FileLink
      filename={filename}
      title={reference.label || filename + location}
      displayPath={workspaceFileDisplayPath(workspaceRoot, target) + location}
      onOpen={() => {
        const report = reportImages(target, actions.files);
        if (report) onOpenWorkspaceFile(target, report);
        else onOpenWorkspaceFile(target);
      }}
    />
  );
}

function InlineSpan({ node, ...props }: ComponentProps<"span"> & ExtraProps) {
  const reference = node?.data?.fileReference;
  return reference ? <FileReference reference={reference}>{props.children}</FileReference> : <span {...props} />;
}

function InlineCode(props: ComponentProps<"code"> & ExtraProps) {
  const reference = props.node?.data?.fileReference;
  const code = <defaultComponents.code {...props} />;
  return reference ? <FileReference reference={reference}>{code}</FileReference> : code;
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

const citationComponents = { a: CitationLink, sup: CitationMarker, span: InlineSpan, inlineCode: InlineCode };

export function ChatCitedResponse({
  text,
  streaming,
  sources,
  citations = [],
  files,
  onOpenFile,
  onOpenImage,
  resolveSourceHref,
  resolveSourceAction,
  onOpenWorkspaceFile,
  workspaceRoot,
}: Omit<CitationContextValue, "citations"> & { text: string; streaming: boolean; citations?: Citation[] }) {
  const visibleText = useStreamingText(text, streaming && !citations.length && !files?.items.length);
  const showCaret = streaming && visibleText.length > 0;
  const contextRef = useRef<CitationContextValue | undefined>(undefined);
  contextRef.current = replaceEqualDeep(contextRef.current, {
    citations,
    sources,
    files,
    resolveSourceHref,
    resolveSourceAction,
    onOpenFile,
    onOpenImage,
    onOpenWorkspaceFile,
    workspaceRoot,
  });
  const unpositionedCitations = citations.filter(
    (citation) =>
      citation.startIndex === undefined ||
      citation.endIndex === undefined ||
      citation.startIndex < 0 ||
      citation.endIndex <= citation.startIndex ||
      citation.endIndex > text.length,
  );
  return (
    <CitationContext value={contextRef.current}>
      <MessageResponse
        caret={showCaret ? "block" : undefined}
        isAnimating={showCaret}
        components={citationComponents}
        rehypePlugins={conversationRehypePlugins}
        remend={fileRemendOptions}
        citations={citations}
      >
        {visibleText}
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
