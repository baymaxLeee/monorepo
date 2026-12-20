import {
  ArtifactPreview,
  type ArtifactPreviewProps,
  resolveArtifactPreviewKind,
} from "@repo/ai-elements/artifact-preview";
import { type StorageDeliveryRef } from "@repo/api";
import { Button } from "@repo/design-system";
import { CodeEditor } from "@repo/editors/code-editor";
import { MarkdownEditor } from "@repo/editors/markdown-editor";
import { useEffect, useState } from "react";

import { useStorageResource } from "../hooks/useStorageResource";
import { reportHtml, type ReportImageLoader } from "../lib/report-images";

export function ChatArtifactPreview({
  asset,
  imageLoader,
  ...props
}: ArtifactPreviewProps & { asset?: StorageDeliveryRef; imageLoader?: ReportImageLoader }) {
  const kind = resolveArtifactPreviewKind(props.kind, props.mimeType, props.filename);
  const resource = useStorageResource(asset, kind === "text" || kind === "markdown" || kind === "html");
  const content = asset ? (resource.content ?? "") : props.content;
  const load = kind === "html" ? imageLoader : undefined;
  const [resolved, setResolved] = useState<{ content: string; load: ReportImageLoader; html?: string }>();
  useEffect(() => {
    if (!load || !content) return;
    let active = true;
    void reportHtml(content, load).then((html) => {
      if (active) setResolved({ content, load, html });
    });
    return () => {
      active = false;
    };
  }, [content, load]);
  const pending = load && content && (resolved?.load !== load || resolved?.content !== content);
  const html = load && content && !pending ? resolved?.html : undefined;
  if ((asset && resource.loading) || pending)
    return <div className="flex h-full items-center justify-center text-sm text-muted-foreground">加载中…</div>;
  if (asset && resource.error)
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-2 p-4 text-sm text-muted-foreground"
        role="alert"
      >
        无法加载预览
        <Button variant="outline" onClick={resource.retry}>
          重试
        </Button>
      </div>
    );
  return (
    <ArtifactPreview
      {...props}
      src={asset && kind !== "html" ? resource.capability?.url : props.src}
      staticHtml={Boolean(html)}
      htmlBaseUrl={!html && asset && kind === "html" ? resource.capability?.url : undefined}
      content={html ?? content}
      onResourceError={asset ? resource.onResourceError : undefined}
      renderMarkdown={(content) => (
        <MarkdownEditor
          value={content}
          imageLoader={imageLoader}
          contentType="markdown"
          editable={false}
          features={{ blockDrag: false, blockMenu: false, codeBlock: true }}
          className="h-full min-h-0 w-full px-5 py-2"
        />
      )}
      renderText={(content) => (
        <CodeEditor value={content} fileName={props.filename} readOnly className="h-full min-h-0 w-full" />
      )}
    />
  );
}
