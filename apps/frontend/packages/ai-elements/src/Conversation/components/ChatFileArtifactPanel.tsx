import { createStorageDownloadUrl, downloadAssetUrl } from "@repo/api";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";

import { fetchAuthorizedBlob, fetchCachedDocumentSource } from "../hooks/useDocumentSource";
import { useConversationProduct } from "../lib/product";
import { reportImageLoader } from "../lib/report-images";
import { useChatStore } from "../store/useChatStore";
import { FileArtifactPanel } from "./FileArtifactPanel";
import { useConversationFileEditor } from "./useConversationFileEditor";

export function ChatFileArtifactPanel({ onClose }: { onClose?: () => void }) {
  const host = useConversationProduct();
  const { product, api } = host;
  const { artifactPreview, closeArtifactPreview } = useChatStore(
    useShallow((state) => ({
      artifactPreview: state.artifactPreview,
      closeArtifactPreview: state.closeArtifactPreview,
    })),
  );
  const { open, conversationId, fileId, token, report } = artifactPreview;
  const editor = useConversationFileEditor(conversationId, fileId, open, token);
  const file = editor.file?.id === fileId ? editor.file : null;
  const imageLoader = useMemo(() => {
    if (!conversationId || !file || (!report && !/\.(?:md|markdown|html?)$/iu.test(file.filename))) return;
    return reportImageLoader(
      report ?? { path: file.filename, images: [] },
      (image) => fetchCachedDocumentSource(conversationId, image.file_id, { kind: "file", version: image.etag }, host),
      (relative) =>
        api
          .authorizeConversationFileDelivery(conversationId, file.id, {
            revision_id: file.revision_id,
            relative_image: relative,
          })
          .then(fetchAuthorizedBlob),
    );
  }, [api, conversationId, file, host, report]);
  return (
    <FileArtifactPanel
      file={
        file
          ? {
              id: file.id,
              title: file.title,
              filename: file.filename,
              mimeType: file.mime_type,
              editable: file.editable,
            }
          : null
      }
      editor={editor}
      imageLoader={imageLoader}
      previewAsset={
        file && conversationId
          ? {
              assetId: file.asset_id,
              revisionId: file.revision_id,
              owner: {
                kind: "conversation-file",
                authorize: api.authorizeConversationFileDelivery,
                product,
                conversationId,
                fileId: file.id,
              },
            }
          : undefined
      }
      revision={token}
      onDownload={
        file && conversationId
          ? async () => {
              const capability = await createStorageDownloadUrl({
                assetId: file.asset_id,
                revisionId: file.revision_id,
                owner: {
                  kind: "conversation-file",
                  authorize: api.authorizeConversationFileDelivery,
                  product,
                  conversationId,
                  fileId: file.id,
                },
              });
              downloadAssetUrl(capability.url, capability.filename);
            }
          : undefined
      }
      onClose={
        onClose
          ? () => {
              void editor.requestNavigation().then((allowed) => {
                if (allowed) onClose();
              });
            }
          : closeArtifactPreview
      }
    />
  );
}
