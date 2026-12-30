import type { SourceItem } from "@repo/ai-elements";
import { Badge, Skeleton } from "@repo/design-system";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger } from "@repo/design-system/shadcn/trace";
import { isFileUIPart, isReasoningFileUIPart, isToolUIPart } from "ai/ui";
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
  nested?: boolean;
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
  nested,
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

  if (part.type === "text") {
    if (variant === "user") {
      return <span className="whitespace-pre-wrap break-words">{part.text}</span>;
    }
    return (
      <ChatCitedResponse
        text={part.text}
        streaming={streaming && part.state === "streaming"}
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
    if (!isReasoningFileUIPart(part)) return file;
    return (
      <TraceCollapsible>
        <TraceCollapsibleTrigger className="min-h-6 text-sm pointer-coarse:min-h-11">推理附件</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>{file}</TraceCollapsibleContent>
      </TraceCollapsible>
    );
  }

  if (isToolUIPart(part)) {
    return (
      <Suspense
        fallback={
          <div aria-hidden="true" className={nested ? "ml-2 border-l border-border/80 py-2 pl-4" : "py-1.5"}>
            <Skeleton className="h-4 w-36 max-w-full" />
          </div>
        }
      >
        <ToolPartView
          nested={nested}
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
    previous.nested === next.nested &&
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
