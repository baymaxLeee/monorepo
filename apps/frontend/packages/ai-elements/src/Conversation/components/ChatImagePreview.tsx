import { ImagePreview } from "@repo/design-system";
import { useShallow } from "zustand/react/shallow";

import { useChatImageSource } from "../hooks/useChatImageSource";
import { type ImagePreviewRef, useChatStore } from "../store/useChatStore";

type Props = { sessionId: string; resolveWorkspaceImage?: (path: string) => Promise<string | undefined> };

export function ChatImagePreview({ sessionId, resolveWorkspaceImage }: Props) {
  const preview = useChatStore((s) => s.imagePreview);
  if (!preview.open || preview.conversationId !== sessionId || !preview.images[preview.index]) return null;
  return (
    <ActivePreview
      key={`${sessionId}:${preview.index}`}
      sessionId={sessionId}
      resolveWorkspaceImage={resolveWorkspaceImage}
      images={preview.images}
      index={preview.index}
    />
  );
}

function ActivePreview({
  sessionId,
  resolveWorkspaceImage,
  images,
  index,
}: Props & { images: ImagePreviewRef[]; index: number }) {
  const { closeImagePreview, setImagePreviewIndex } = useChatStore(
    useShallow((s) => ({ closeImagePreview: s.closeImagePreview, setImagePreviewIndex: s.setImagePreviewIndex })),
  );
  const current = images[index]!;
  const source = useChatImageSource(sessionId, current, resolveWorkspaceImage);
  const items = images.map((image, i) => ({
    alt: image.filename,
    src: i === index ? source.src : undefined,
    error: i === index && source.error,
  }));
  return (
    <ImagePreview
      images={items}
      open
      index={index}
      onOpenChange={(open) => {
        if (!open) closeImagePreview();
      }}
      onIndexChange={setImagePreviewIndex}
    />
  );
}
