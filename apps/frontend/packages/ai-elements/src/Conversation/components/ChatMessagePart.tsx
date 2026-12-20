import { Reasoning, ReasoningAttachmentContent, ReasoningTrigger, type SourceItem } from "@repo/ai-elements";
import { ReasoningContent } from "@repo/ai-elements/reasoning-content";
import { Badge, Spinner } from "@repo/design-system";
import { isFileUIPart, isReasoningFileUIPart, isToolUIPart } from "ai";
import { SparklesIcon } from "lucide-react";
import { lazy, memo, Suspense, useCallback } from "react";

import { FileTag } from "../../FileTag";
import { useChatImageSource } from "../hooks/useChatImageSource";
import type {
  InteractionPresentationBinding,
  InteractionResponseController,
  InteractionResponsePresentationState,
} from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "../lib/chat-message";
import { conversationFileIdFromFilePart, documentIdFromFilePart, inlineFileUrl } from "../lib/file-parts";
import type { MessageFiles } from "../lib/message-files";
import { workspaceFileDisplayPath, workspaceFileRef } from "../lib/workspace-file-path";
import { type ImagePreviewRef, useChatStore } from "../store/useChatStore";
import { shallowEqualSnapshot, shallowEqualSnapshotList } from "./chat-render-cache";
import { ChatCitedResponse } from "./ChatCitedResponse";
import type { MessageFileHost } from "./ChatFileLink";
import { ChatMessageFilePart } from "./ChatMessageFilePart";
import { SteeringBubble } from "./SteeringBubble";
const ToolPartView = lazy(() => import("./ChatToolPart").then((m) => ({ default: m.ChatToolPart })));

export type MessageImage = ImagePreviewRef & { partIndex: number };

export function openMessageImage(conversationId: string, images: MessageImage[], partIndex: number) {
  const selected = images.findIndex((image) => image.partIndex === partIndex);
  if (selected >= 0) useChatStore.getState().openImagePreview(conversationId, images, selected);
}

type ChatMessagePartProps = MessageFileHost & {
  part: ChatUIMessage["parts"][number];
  sources: SourceItem[];
  files: MessageFiles;
  partIndex: number;
  conversationId: string;
  delegatedParentSessionId?: string;
  streaming: boolean;
  variant: "user" | "assistant";
  onOpenArtifact?: (documentId: string) => void;
  resolveSourceHref?: (source: SourceItem) => string | undefined;
  resolveSourceAction?: (source: SourceItem) => (() => Promise<void>) | undefined;
  imageRefs: MessageImage[];
  interactionBindings?: readonly InteractionPresentationBinding[];
  interactionResponseState?: InteractionResponsePresentationState;
  interactionController?: InteractionResponseController;
};

function ReferencedImageTag({
  tag,
  conversationId,
  fileId,
  documentId,
  workspaceRef,
  resolveWorkspaceImage,
}: {
  tag: { filename: string; displayPath: string; onOpen?: () => void };
  conversationId: string;
  fileId: string | null;
  documentId: string | null;
  workspaceRef?: string;
  resolveWorkspaceImage?: ChatMessagePartProps["resolveWorkspaceImage"];
}) {
  const source = useChatImageSource(
    conversationId,
    { fileId: fileId ?? undefined, documentId: documentId ?? undefined, workspacePath: workspaceRef },
    resolveWorkspaceImage,
    192,
  );
  return <FileTag {...tag} thumbnailUrl={source.src ?? undefined} />;
}

export const ChatMessagePart = memo(function ChatMessagePart({
  part,
  sources,
  files,
  partIndex,
  conversationId,
  delegatedParentSessionId,
  streaming,
  variant,
  onOpenArtifact,
  onOpenFile,
  onOpenWorkspaceFile,
  resolveWorkspaceImage,
  workspaceRoot,
  resolveSourceHref,
  resolveSourceAction,
  imageRefs,
  interactionBindings,
  interactionResponseState,
  interactionController,
}: ChatMessagePartProps) {
  const onOpenImage = useCallback(
    (index: number) => openMessageImage(conversationId, imageRefs, index),
    [conversationId, imageRefs],
  );

  if (part.type === "reasoning") {
    const isReasoningStreaming = streaming && part.state === "streaming";
    if (!isReasoningStreaming && !part.text.trim()) {
      return null;
    }
    return (
      <Reasoning isStreaming={isReasoningStreaming}>
        <ReasoningTrigger />
        <ReasoningContent>{part.text}</ReasoningContent>
      </Reasoning>
    );
  }

  if (part.type === "text") {
    if (variant === "user") {
      return <span className="whitespace-pre-wrap break-words">{part.text}</span>;
    }
    return (
      <ChatCitedResponse
        text={part.text}
        streaming={streaming}
        sources={sources}
        files={files}
        onOpenImage={onOpenImage}
        onOpenFile={onOpenFile}
        citations={part.citations}
        resolveSourceHref={resolveSourceHref}
        resolveSourceAction={resolveSourceAction}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        workspaceRoot={workspaceRoot}
      />
    );
  }

  if (part.type === "steering-message") {
    const parentMessage = part.id.startsWith("agent-message-parent:");
    return (
      <SteeringBubble source={parentMessage ? "parent" : "user"}>
        {part.parts.map((item, index) =>
          item.type === "text" ? (
            <span key={`${part.id}-${index}`} className="whitespace-pre-wrap break-words">
              {item.text}
            </span>
          ) : (
            <span key={`${part.id}-${index}`} className="text-muted-foreground">
              {item.filename ?? "附件"}
            </span>
          ),
        )}
      </SteeringBubble>
    );
  }

  if (part.type === "data-skill-activation") {
    const name = (part.data as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string" || !name) {
      return null;
    }
    return (
      <Badge variant="secondary" className="h-6 gap-1 rounded-full px-2 font-mono text-xs">
        <SparklesIcon className="size-3" />
        {name}
      </Badge>
    );
  }

  if (isFileUIPart(part)) {
    if (variant === "user") {
      const ref = workspaceFileRef(part);
      const fileId = conversationFileIdFromFilePart(part);
      const documentId = documentIdFromFilePart(part);
      const inline = inlineFileUrl(part);
      const filename = part.filename || ref?.split(/[\\/]/u).at(-1) || "附件";
      const open =
        part.mediaType.startsWith("image/") && (ref || inline || documentId || fileId)
          ? () => onOpenImage(partIndex)
          : ref
            ? onOpenWorkspaceFile
              ? () => onOpenWorkspaceFile(ref)
              : undefined
            : fileId
              ? onOpenFile
                ? () => onOpenFile(fileId)
                : undefined
              : documentId
                ? onOpenArtifact
                  ? () => onOpenArtifact(documentId)
                  : undefined
                : undefined;
      const tag = {
        filename,
        displayPath: ref ? workspaceFileDisplayPath(workspaceRoot, ref) : filename,
        onOpen: open,
      };
      if (part.mediaType.startsWith("image/") && !inline && (ref || fileId || documentId)) {
        return (
          <ReferencedImageTag
            key={JSON.stringify([conversationId, ref, fileId, documentId])}
            tag={tag}
            conversationId={conversationId}
            fileId={fileId}
            documentId={documentId}
            workspaceRef={ref}
            resolveWorkspaceImage={resolveWorkspaceImage}
          />
        );
      }
      return <FileTag {...tag} thumbnailUrl={part.mediaType.startsWith("image/") ? inline : undefined} />;
    }
    return (
      <ChatMessageFilePart
        part={part}
        conversationId={conversationId}
        partIndex={partIndex}
        variant={variant}
        onOpenArtifact={onOpenArtifact}
        onOpenFile={onOpenFile}
        onOpenImage={onOpenImage}
      />
    );
  }

  if (isReasoningFileUIPart(part)) {
    return (
      <Reasoning defaultOpen={false}>
        <ReasoningTrigger>推理附件</ReasoningTrigger>
        <ReasoningAttachmentContent>
          <ChatMessageFilePart
            part={part}
            conversationId={conversationId}
            partIndex={partIndex}
            variant={variant}
            onOpenArtifact={onOpenArtifact}
            onOpenFile={onOpenFile}
            onOpenImage={onOpenImage}
          />
        </ReasoningAttachmentContent>
      </Reasoning>
    );
  }

  if (isToolUIPart(part)) {
    return (
      <Suspense
        fallback={
          <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            加载工具…
          </span>
        }
      >
        <ToolPartView
          fileHost={{ onOpenFile, onOpenWorkspaceFile, resolveWorkspaceImage, workspaceRoot }}
          conversationId={conversationId}
          delegatedParentSessionId={delegatedParentSessionId}
          part={part}
          interactionBindings={interactionBindings}
          interactionResponseState={interactionResponseState}
          interactionController={interactionController}
        />
      </Suspense>
    );
  }

  return null;
}, sameMessagePartProps);

// ReactChatState snapshots every part with a top-level spread on each delta.
// Compare that public snapshot shape so unchanged siblings keep their subtree.
function sameMessagePartProps(previous: ChatMessagePartProps, next: ChatMessagePartProps) {
  return (
    shallowEqualSnapshot(previous.part, next.part) &&
    shallowEqualSnapshotList(previous.sources, next.sources) &&
    (next.part.type !== "text" || shallowEqualSnapshotList(previous.files.items, next.files.items)) &&
    previous.partIndex === next.partIndex &&
    previous.conversationId === next.conversationId &&
    previous.delegatedParentSessionId === next.delegatedParentSessionId &&
    previous.streaming === next.streaming &&
    previous.variant === next.variant &&
    previous.onOpenArtifact === next.onOpenArtifact &&
    previous.onOpenFile === next.onOpenFile &&
    previous.onOpenWorkspaceFile === next.onOpenWorkspaceFile &&
    previous.resolveWorkspaceImage === next.resolveWorkspaceImage &&
    previous.workspaceRoot === next.workspaceRoot &&
    previous.resolveSourceHref === next.resolveSourceHref &&
    previous.resolveSourceAction === next.resolveSourceAction &&
    shallowEqualSnapshotList(previous.imageRefs, next.imageRefs) &&
    previous.interactionBindings === next.interactionBindings &&
    previous.interactionResponseState === next.interactionResponseState &&
    previous.interactionController === next.interactionController
  );
}
