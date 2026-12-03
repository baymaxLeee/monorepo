import { resolveArtifactPreviewKind } from "@repo/ai-elements";
import { FileArtifactPanel } from "@repo/ai-elements/conversation/components/FileArtifactPanel";
import type { DesktopBridge } from "@repo/runtime/desktop";
import { useEffect, useState } from "react";

import { useLocalFileEditor } from "../hooks/useLocalFileEditor";

export function LocalFileArtifactPanel({
  bridge,
  sessionId,
  path,
  onClose,
}: {
  bridge: DesktopBridge;
  sessionId: string;
  path: string;
  onClose: () => void;
}) {
  const { file, savedContent, editor } = useLocalFileEditor(bridge, sessionId, path);
  const filename = path.split("/").at(-1) ?? path;
  const previewKind = resolveArtifactPreviewKind(undefined, file?.mediaType, filename);
  const binaryPreviewable = ["image", "video", "audio", "pdf"].includes(previewKind);
  const [previewSrc, setPreviewSrc] = useState<string>();
  useEffect(() => {
    if (file?.kind !== "binary" || !binaryPreviewable) {
      setPreviewSrc(undefined);
      return;
    }
    const encoded = atob(file.contentBase64);
    const buffer = new ArrayBuffer(encoded.length);
    const bytes = new Uint8Array(buffer);
    for (let index = 0; index < encoded.length; index += 1) bytes[index] = encoded.charCodeAt(index);
    const url = URL.createObjectURL(new Blob([buffer], { type: file.mediaType }));
    setPreviewSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [binaryPreviewable, file]);
  return (
    <FileArtifactPanel
      file={
        file
          ? {
              id: `${sessionId}:${path}`,
              title: filename,
              filename,
              mimeType: file.mediaType,
              editable: file.kind === "text",
            }
          : null
      }
      editor={editor}
      previewContent={savedContent}
      previewSrc={previewSrc}
      previewUnsupported={file?.kind === "binary" && !binaryPreviewable}
      revision={path}
      onClose={onClose}
    />
  );
}
