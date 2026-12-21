import { Reasoning, ReasoningAttachmentContent, ReasoningTrigger, type SourceItem } from "@repo/ai-elements";
import { ReasoningContent } from "@repo/ai-elements/reasoning-content";
import { Badge, Spinner } from "@repo/design-system";
import { isFileUIPart, isReasoningFileUIPart, isToolUIPart } from "ai";
import { SparklesIcon } from "lucide-react";
import { lazy, memo, Suspense, useCallback } from "react";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
  InteractionResponsePresentationState,
} from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "../lib/chat-message";
import type { MessageFiles } from "../lib/message-files";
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
            <ChatMessageFilePart
              key={`${part.id}-${index}`}
              part={item}
              variant={parentMessage ? "assistant" : "user"}
              conversationId={conversationId}
              onOpenArtifact={onOpenArtifact}
              onOpenFile={onOpenFile}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
              resolveWorkspaceImage={resolveWorkspaceImage}
              workspaceRoot={workspaceRoot}
            />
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

  if (isFileUIPart(part) || isReasoningFileUIPart(part)) {
    const file = (
      <ChatMessageFilePart
        part={part}
        conversationId={conversationId}
        variant={variant}
        onOpenArtifact={onOpenArtifact}
        onOpenFile={onOpenFile}
        onOpenImage={() => onOpenImage(partIndex)}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        resolveWorkspaceImage={resolveWorkspaceImage}
        workspaceRoot={workspaceRoot}
      />
    );
    return isReasoningFileUIPart(part) ? (
      <Reasoning defaultOpen={false}>
        <ReasoningTrigger>推理附件</ReasoningTrigger>
        <ReasoningAttachmentContent>{file}</ReasoningAttachmentContent>
      </Reasoning>
    ) : (
      file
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
