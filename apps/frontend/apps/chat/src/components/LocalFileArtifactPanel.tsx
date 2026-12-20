import { resolveArtifactPreviewKind } from "@repo/ai-elements/artifact-preview";
import { FileArtifactPanel } from "@repo/ai-elements/conversation/components/FileArtifactPanel";
import { workspaceReportImageLoader, type ReportImages } from "@repo/ai-elements/conversation/lib/report-images";
import type { DesktopBridge } from "@repo/shared/desktop";
import { useMemo } from "react";

import { useLocalFileEditor } from "../hooks/useLocalFileEditor";

export function LocalFileArtifactPanel({
  bridge,
  sessionId,
  path,
  report,
  onClose,
}: {
  bridge: DesktopBridge;
  sessionId: string;
  path: string;
  report?: ReportImages;
  onClose: () => void;
}) {
  const { file, savedContent, editor } = useLocalFileEditor(bridge, sessionId, path);
  const imageLoader = useMemo(
    () =>
      workspaceReportImageLoader(path, report, async (imagePath) => {
        const image = await bridge.readFile(sessionId, imagePath);
        if (image.kind !== "binary" || !image.previewUrl) throw new Error("Missing report image");
        const response = await fetch(image.previewUrl, { credentials: "omit", referrerPolicy: "no-referrer" });
        if (!response.ok) throw new Error("Cannot read report image");
        return response.blob();
      }),
    [bridge, sessionId, path, report],
  );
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
      imageLoader={imageLoader}
      previewContent={savedContent}
      previewSrc={file?.kind === "binary" && binaryPreviewable ? file.previewUrl : undefined}
      previewUnsupported={file?.kind === "binary" && !binaryPreviewable}
      revision={path}
      onClose={onClose}
    />
  );
}
