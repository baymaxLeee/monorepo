import { resolveArtifactPreviewKind } from "@repo/ai-elements/artifact-preview";
import { FileArtifactPanel } from "@repo/ai-elements/conversation/components/FileArtifactPanel";
import type { DesktopBridge } from "@repo/runtime/desktop";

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
      previewSrc={file?.kind === "binary" && binaryPreviewable ? file.previewUrl : undefined}
      previewUnsupported={file?.kind === "binary" && !binaryPreviewable}
      revision={path}
      onClose={onClose}
    />
  );
}
