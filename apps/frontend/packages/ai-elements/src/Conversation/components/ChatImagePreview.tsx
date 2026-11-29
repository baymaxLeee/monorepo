import { ImagePreview } from "@repo/design-system";
import { useShallow } from "zustand/react/shallow";

import { useDocumentBlobUrls } from "../hooks/useDocumentSource";
import { useChatStore } from "../store/useChatStore";

export function ChatImagePreview({ sessionId }: { sessionId: string }) {
  const { imagePreview, closeImagePreview, setImagePreviewIndex } = useChatStore(
    useShallow((s) => ({
      imagePreview: s.imagePreview,
      closeImagePreview: s.closeImagePreview,
      setImagePreviewIndex: s.setImagePreviewIndex,
    })),
  );
  const { conversationId, images, index } = imagePreview;
  const open = imagePreview.open && conversationId === sessionId;

  const documentIds = open ? images.flatMap((image) => (image.documentId ? [image.documentId] : [])) : [];
  const urls = useDocumentBlobUrls(conversationId ?? undefined, documentIds);
  const byId = new Map(documentIds.map((id, i) => [id, urls[i]]));
  const items = images.map((image) => ({
    src: image.inlineUrl ?? (image.documentId && byId.get(image.documentId)),
    alt: image.filename,
  }));

  return (
    <ImagePreview
      images={items}
      open={open}
      index={index}
      onOpenChange={(next) => {
        if (!next) {
          closeImagePreview();
        }
      }}
      onIndexChange={setImagePreviewIndex}
    />
  );
}
