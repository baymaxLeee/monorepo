import type { FileUIPart, ReasoningFileUIPart } from "ai";

import { FileLink, FileTag } from "../../FileTag";
import { useChatImageSource } from "../hooks/useChatImageSource";
import { filePartSource } from "../lib/file-parts";
import { workspaceFileDisplayPath } from "../lib/workspace-file-path";
import { type ImagePreviewRef, useChatStore } from "../store/useChatStore";
import type { MessageFileHost } from "./ChatFileLink";

function ReferencedImageTag({
  tag,
  conversationId,
  image,
  resolveWorkspaceImage,
}: {
  tag: { filename: string; displayPath: string; onOpen?: () => void };
  conversationId: string;
  image: ImagePreviewRef;
  resolveWorkspaceImage?: MessageFileHost["resolveWorkspaceImage"];
}) {
  const source = useChatImageSource(conversationId, image, resolveWorkspaceImage, 192);
  return <FileTag {...tag} thumbnailUrl={source.src ?? undefined} />;
}

export function ChatMessageFilePart({
  part,
  conversationId,
  onOpenArtifact,
  onOpenFile,
  onOpenImage,
  onOpenWorkspaceFile,
  resolveWorkspaceImage,
  workspaceRoot,
  variant,
}: MessageFileHost & {
  part: FileUIPart | ReasoningFileUIPart;
  conversationId: string;
  onOpenArtifact?: (documentId: string) => void;
  onOpenImage?: () => void;
  variant: "user" | "assistant";
}) {
  const source = filePartSource(part, variant);
  if (!source) {
    if (variant === "user" && part.type === "file") return <FileTag filename={part.filename || "附件"} />;
    return <span className="type-caption text-muted-foreground">附件无效</span>;
  }
  const { workspacePath: ref, fileId, documentId, inlineUrl: inline, filename: name } = source;
  const filename = name || ref?.split(/[\\/]/u).at(-1) || "附件";
  const displayPath = ref ? workspaceFileDisplayPath(workspaceRoot, ref) : filename;
  const isImage = part.mediaType.startsWith("image/");
  let onOpen;
  if (isImage) onOpen = onOpenImage ?? (() => useChatStore.getState().openImagePreview(conversationId, [source], 0));
  else if (ref && onOpenWorkspaceFile) onOpen = () => onOpenWorkspaceFile(ref);
  else if (fileId && onOpenFile) onOpen = () => onOpenFile(fileId);
  else if (documentId && onOpenArtifact) onOpen = () => onOpenArtifact(documentId);
  if (variant === "assistant") {
    return (
      <FileLink
        filename={name || part.mediaType}
        title={filename}
        displayPath={displayPath}
        onOpen={onOpen}
        downloadUrl={isImage ? undefined : inline}
      />
    );
  }
  const tag = { filename, displayPath, onOpen };
  if (isImage && !inline) {
    return (
      <ReferencedImageTag
        key={JSON.stringify([conversationId, ref, fileId, documentId])}
        tag={tag}
        conversationId={conversationId}
        image={source}
        resolveWorkspaceImage={resolveWorkspaceImage}
      />
    );
  }
  return <FileTag {...tag} thumbnailUrl={isImage ? inline : undefined} />;
}
