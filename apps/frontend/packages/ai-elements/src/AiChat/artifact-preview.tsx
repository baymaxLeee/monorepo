import { cn, isPublicHttpUrl } from "@repo/shared";
import type { HTMLAttributes, ReactNode } from "react";
import { useLayoutEffect, useRef } from "react";

import {
  Artifact,
  ArtifactActions,
  ArtifactContent,
  ArtifactDescription,
  ArtifactHeader,
  ArtifactTitle,
} from "./artifact";
import { MessageResponse } from "./message-response";

export type ArtifactPreviewKind = "html" | "markdown" | "text" | "image" | "video" | "audio" | "pdf";

function isAllowedArtifactSrc(src: string): boolean {
  // Asset mints signed, same-origin resource paths. Reject network-path
  // references and URL-normalization escapes instead of discarding relative URLs.
  if (src.startsWith("/")) {
    return !src.startsWith("//") && !/[\\\u0000-\u0020\u007f]/.test(src);
  }
  if (src.startsWith("blob:")) {
    return true;
  }
  if (/^app:\/\/platform\/__desktop_preview__\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(src)) {
    return true;
  }
  return isPublicHttpUrl(src);
}

export type ArtifactPreviewProps = HTMLAttributes<HTMLDivElement> & {
  title: string;
  filename?: string;
  content: string;
  src?: string;
  kind?: ArtifactPreviewKind;
  mimeType?: string;
  actions?: ReactNode;
  showHeader?: boolean;
  renderMarkdown?: (content: string) => ReactNode;
  renderText?: (content: string) => ReactNode;
  htmlBaseUrl?: string;
  staticHtml?: boolean;
  onResourceError?: () => void;
};

const HIDDEN_SCROLLBARS_STYLE =
  "<style data-artifact-hidden-scrollbars>:where(html,body,*){scrollbar-width:none!important;-ms-overflow-style:none!important;scrollbar-gutter:auto!important}:where(html,body,*)::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}</style>";

function escapeHtmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function prepareArtifactHtml(content: string, baseUrl?: string): string {
  const base = baseUrl ? `<base href="${escapeHtmlAttribute(baseUrl)}">` : "";
  const injection = `${base}${HIDDEN_SCROLLBARS_STYLE}`;
  const head = /<head(?:\s[^>]*)?>/i.exec(content);
  if (head?.index !== undefined) {
    const offset = head.index + head[0].length;
    return `${content.slice(0, offset)}${injection}${content.slice(offset)}`;
  }
  const html = /<html(?:\s[^>]*)?>/i.exec(content);
  if (html?.index !== undefined) {
    const offset = html.index + html[0].length;
    return `${content.slice(0, offset)}<head>${injection}</head>${content.slice(offset)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(content);
  const offset = doctype?.[0].length ?? 0;
  return `${content.slice(0, offset)}<head>${injection}</head>${content.slice(offset)}`;
}

export function resolveArtifactPreviewKind(
  kind?: ArtifactPreviewKind,
  mimeType?: string,
  filename?: string,
): ArtifactPreviewKind {
  if (kind) {
    return kind;
  }
  mimeType = mimeType?.split(";")[0].trim().toLowerCase();
  filename = filename?.toLowerCase();
  if (mimeType?.startsWith("image/")) {
    return "image";
  }
  if (mimeType?.startsWith("video/")) {
    return "video";
  }
  if (mimeType?.startsWith("audio/")) {
    return "audio";
  }
  if (mimeType?.includes("pdf") || filename?.endsWith(".pdf")) {
    return "pdf";
  }
  if (mimeType?.includes("html") || filename?.endsWith(".html") || filename?.endsWith(".htm")) {
    return "html";
  }
  if (mimeType?.includes("markdown") || filename?.endsWith(".md") || filename?.endsWith(".markdown")) {
    return "markdown";
  }
  return "text";
}

export function ArtifactPreview({
  className,
  title,
  filename,
  content,
  src,
  kind,
  mimeType,
  actions,
  showHeader = true,
  renderMarkdown,
  renderText,
  htmlBaseUrl,
  staticHtml,
  onResourceError,
  ...props
}: ArtifactPreviewProps) {
  const resolvedKind = resolveArtifactPreviewKind(kind, mimeType, filename);
  const editorBacked =
    (resolvedKind === "markdown" && Boolean(renderMarkdown)) || (resolvedKind === "text" && Boolean(renderText));
  const safeSrc = src && isAllowedArtifactSrc(src) ? src : undefined;
  const safeHtmlBaseUrl = htmlBaseUrl && isAllowedArtifactSrc(htmlBaseUrl) ? htmlBaseUrl : undefined;
  return (
    <Artifact className={cn("h-full min-h-0 min-w-0", className)} {...props}>
      {showHeader ? (
        <ArtifactHeader className="shrink-0">
          <div className="min-w-0">
            <ArtifactTitle className="truncate">{title}</ArtifactTitle>
            {filename || mimeType ? (
              <ArtifactDescription className="truncate">
                {[resolvedKind, filename, mimeType].filter(Boolean).join(" · ")}
              </ArtifactDescription>
            ) : null}
          </div>
          {actions ? <ArtifactActions>{actions}</ArtifactActions> : null}
        </ArtifactHeader>
      ) : null}
      <ArtifactContent className={cn("min-h-0 p-0", editorBacked && "overflow-hidden")}>
        {resolvedKind === "image" && safeSrc ? (
          <div className="flex h-full min-h-[40svh] items-center justify-center bg-muted/20 p-4">
            <img
              src={safeSrc}
              onError={onResourceError}
              referrerPolicy="no-referrer"
              alt={title}
              className="max-h-[70svh] max-w-full object-contain"
            />
          </div>
        ) : resolvedKind === "video" && safeSrc ? (
          // biome-ignore lint/a11y/useMediaCaption: uploaded media has no separate caption track
          <ArtifactMedia kind="video" src={safeSrc} onError={onResourceError} />
        ) : resolvedKind === "audio" && safeSrc ? (
          <div className="flex min-h-[20svh] items-center justify-center p-6">
            {/* biome-ignore lint/a11y/useMediaCaption: uploaded media has no separate caption track */}
            <ArtifactMedia kind="audio" src={safeSrc} onError={onResourceError} />
          </div>
        ) : resolvedKind === "pdf" && safeSrc ? (
          <iframe
            title={title}
            src={safeSrc}
            onError={onResourceError}
            referrerPolicy="no-referrer"
            className="h-full min-h-[60svh] min-w-0 w-full bg-white"
          />
        ) : resolvedKind === "html" ? (
          <iframe
            title={title}
            allowFullScreen
            onError={onResourceError}
            src={safeSrc && !safeHtmlBaseUrl ? safeSrc : undefined}
            srcDoc={safeSrc && !safeHtmlBaseUrl ? undefined : prepareArtifactHtml(content, safeHtmlBaseUrl)}
            referrerPolicy="no-referrer"
            sandbox={staticHtml ? "" : "allow-scripts allow-forms allow-modals allow-popups allow-downloads"}
            className="h-full min-h-[60svh] min-w-0 w-full bg-white"
          />
        ) : resolvedKind === "markdown" && renderMarkdown ? (
          renderMarkdown(content)
        ) : resolvedKind === "markdown" ? (
          <div className="p-4">
            <MessageResponse>{content}</MessageResponse>
          </div>
        ) : renderText ? (
          renderText(content)
        ) : (
          <pre className="h-full min-h-[60svh] scrollbar-hide overflow-auto whitespace-pre-wrap p-4 text-sm">
            {content}
          </pre>
        )}
      </ArtifactContent>
    </Artifact>
  );
}

function ArtifactMedia({ kind, src, onError }: { kind: "video" | "audio"; src: string; onError?: () => void }) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  useLayoutEffect(() => {
    const media = ref.current;
    if (!media) return;
    const position = media.currentTime;
    const playing = !media.paused;
    const restore = () => {
      if (position > 0) media.currentTime = position;
      if (playing) void media.play().catch(() => {});
    };
    media.addEventListener("loadedmetadata", restore, { once: true });
    media.src = src;
    media.load();
    return () => media.removeEventListener("loadedmetadata", restore);
  }, [src]);
  return kind === "video" ? (
    <video ref={ref} controls preload="metadata" onError={onError} className="h-full min-h-[40svh] w-full bg-black" />
  ) : (
    <audio ref={ref} controls preload="metadata" onError={onError} className="w-full max-w-xl" />
  );
}
