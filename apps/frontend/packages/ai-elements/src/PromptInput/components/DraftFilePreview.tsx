import { Dialog, DialogContent, DialogTitle, ImagePreview } from "@repo/design-system";
import { useEffect, useState } from "react";

import { ArtifactPreview, resolveArtifactPreviewKind } from "../../AiChat/artifact-preview";

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

export function DraftFilePreview({ file, imageUrl, onClose }: { file: File; imageUrl?: string; onClose: () => void }) {
  const [url, setUrl] = useState(imageUrl);
  const [content, setContent] = useState<string>();
  const [failed, setFailed] = useState(false);
  const kind = resolveArtifactPreviewKind(undefined, file.type, file.name);
  const readText =
    file.type.startsWith("text/") ||
    kind === "markdown" ||
    kind === "html" ||
    /(?:json|xml|javascript|yaml)/i.test(file.type);
  const textPreviewTooLarge = readText && file.size > MAX_TEXT_PREVIEW_BYTES;
  const media = kind === "image" || kind === "video" || kind === "audio" || file.type === "application/pdf";

  useEffect(() => {
    const src = imageUrl ?? URL.createObjectURL(file);
    setUrl(src);
    let active = true;
    let reader: FileReader | undefined;
    setContent(undefined);
    setFailed(false);
    if (readText && !textPreviewTooLarge) {
      reader = new FileReader();
      reader.onload = () => {
        if (active && typeof reader?.result === "string") setContent(reader.result);
      };
      reader.onerror = () => {
        if (active) setFailed(true);
      };
      reader.readAsText(file);
    }
    return () => {
      active = false;
      if (reader?.readyState === FileReader.LOADING) reader.abort();
      if (!imageUrl) URL.revokeObjectURL(src);
    };
  }, [file, imageUrl, readText, textPreviewTooLarge]);

  if (kind === "image")
    return (
      <ImagePreview
        images={[{ src: url, alt: file.name }]}
        open
        index={0}
        onIndexChange={() => {}}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      />
    );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[85svh] overflow-auto sm:max-w-2xl">
        <DialogTitle className="break-all">{file.name}</DialogTitle>
        {textPreviewTooLarge ? (
          <p role="status">附件超过 2 MiB，无法在线预览，请下载后查看。</p>
        ) : failed ? (
          <p role="alert">无法读取附件</p>
        ) : readText && content === undefined ? (
          <p role="status">正在读取附件…</p>
        ) : (media && url) || content !== undefined ? (
          <ArtifactPreview
            filename={file.name}
            title={file.name}
            mimeType={file.type}
            kind={readText && kind === "html" ? "text" : kind}
            showHeader={false}
            content={content ?? ""}
            src={media ? url : undefined}
          />
        ) : null}
        {url && (
          <a className="text-link underline" href={url} download={file.name}>
            下载附件
          </a>
        )}
      </DialogContent>
    </Dialog>
  );
}
