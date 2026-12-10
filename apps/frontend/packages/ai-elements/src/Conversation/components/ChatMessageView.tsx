import {
  Message as AiMessage,
  MessageAction,
  MessageActions,
  MessageBranch,
  MessageBranchNext,
  MessageBranchPage,
  MessageBranchPrevious,
  MessageBranchSelector,
  MessageContent,
  MessageToolbar,
  type SourceItem,
} from "@repo/ai-elements";
import { type MessageRating, type MessageBranchGroup } from "@repo/api/chat";
import { Button, Spinner } from "@repo/design-system";
import { cn } from "@repo/shared";
import { isFileUIPart, isReasoningFileUIPart, isToolUIPart } from "ai";
import {
  CheckIcon,
  CopyIcon,
  PencilIcon,
  RefreshCwIcon,
  SaveIcon,
  ThumbsUpIcon,
  ThumbsDownIcon,
  XIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { InteractionResponseController } from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "../lib/chat-message";
import { conversationFileIdFromFilePart, documentIdFromFilePart, inlineImageUrl } from "../lib/file-parts";
import { workspaceFileRef } from "../lib/workspace-file-path";
import { type ImagePreviewRef, useChatStore } from "../store/useChatStore";
import { shallowEqualSnapshotList } from "./chat-render-cache";
import { ChatCheckpoint } from "./ChatCheckpoint";
import { Sources } from "./ChatCitedResponse";
import { ChatMessagePart } from "./ChatMessagePart";
import { visibleMessageParts } from "./ChatPlanState";

const StableSources = memo(
  function StableSources({
    sources,
    resolveSourceHref,
    resolveSourceAction,
  }: Pick<ChatMessageViewProps, "resolveSourceHref" | "resolveSourceAction"> & { sources: SourceItem[] }) {
    return (
      <Sources sources={sources} resolveSourceHref={resolveSourceHref} resolveSourceAction={resolveSourceAction} />
    );
  },
  (previous, next) =>
    shallowEqualSnapshotList(previous.sources, next.sources) &&
    previous.resolveSourceHref === next.resolveSourceHref &&
    previous.resolveSourceAction === next.resolveSourceAction,
);

export interface ChatMessageViewProps {
  message: ChatUIMessage;
  partIndex?: number;
  showHeader?: boolean;
  showFooter?: boolean;
  rating?: MessageRating;
  onFeedback?: (id: string, rating: MessageRating | null) => Promise<void>;
  onFork?: (messageId: string) => Promise<void>;
  conversationId: string;
  delegatedParentSessionId?: string;
  streaming: boolean;
  onOpenArtifact?: (documentId: string) => void;
  onOpenFile?: (fileId: string) => void;
  onOpenWorkspaceFile?: (path: string) => void;
  resolveWorkspaceImage?: (path: string) => Promise<string | undefined>;
  workspaceRoot?: string;
  resolveSourceHref?: (source: SourceItem) => string | undefined;
  resolveSourceAction?: (source: SourceItem) => (() => Promise<void>) | undefined;
  branch?: MessageBranchGroup;
  onSelectBranch?: (leafMessageId: string) => Promise<void>;
  onEditMessage?: (messageId: string, parts: ChatUIMessage["parts"]) => Promise<void>;
  onRegenerate?: (messageId: string) => Promise<void>;
  interactionController?: InteractionResponseController;
  busy: boolean;
}

export function ChatMessageView({
  message,
  partIndex,
  showHeader = true,
  showFooter = true,
  rating,
  onFeedback,
  onFork,
  conversationId,
  delegatedParentSessionId,
  streaming,
  onOpenArtifact,
  onOpenFile,
  onOpenWorkspaceFile,
  resolveWorkspaceImage,
  workspaceRoot,
  resolveSourceHref,
  resolveSourceAction,
  branch,
  onSelectBranch,
  onEditMessage,
  onRegenerate,
  interactionController,
  busy,
}: ChatMessageViewProps) {
  const isUser = message.role === "user";
  const variant = isUser ? "user" : "assistant";
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(() =>
    message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n"),
  );
  const [actionBusy, setActionBusy] = useState(false);
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyResetRef = useRef<number | null>(null);

  const projection = messageViewProjection(message);
  const { copyText, imageRefs, sources, visibleParts } = projection;
  const openImagePreview = useChatStore((s) => s.openImagePreview);
  useEffect(
    () => () => {
      if (copyResetRef.current !== null) window.clearTimeout(copyResetRef.current);
    },
    [],
  );
  const imageRefsRef = useRef(imageRefs);
  useLayoutEffect(() => {
    imageRefsRef.current = imageRefs;
  }, [imageRefs]);
  const onOpenImage = useCallback(
    (partIndex: number) => {
      const refs = imageRefsRef.current;
      const idx = refs.findIndex((ref) => ref.partIndex === partIndex);
      if (idx >= 0) openImagePreview(conversationId, refs, idx);
    },
    [conversationId, openImagePreview],
  );

  return (
    <AiMessage from={message.role} className={cn(!isUser && "max-w-full items-stretch")}>
      <div
        data-slot="message-turn-content"
        className={cn("flex min-w-0 flex-col", isUser ? "ml-auto w-fit max-w-[80%] items-end" : "w-full items-stretch")}
      >
        <MessageContent
          className={cn(
            isUser ? "block leading-6 pointer-coarse:text-base pointer-coarse:leading-6" : "w-full space-y-3",
          )}
        >
          {showHeader && message.role === "assistant" && <TurnDuration durationMs={message.metadata?.durationMs} />}
          {visibleParts.map(
            (part, index) =>
              part &&
              (partIndex === undefined || partIndex === index) && (
                <ChatMessagePart
                  key={partKey(message.id, part, index)}
                  part={part}
                  sources={sources}
                  partIndex={index}
                  conversationId={conversationId}
                  delegatedParentSessionId={delegatedParentSessionId}
                  streaming={streaming}
                  variant={variant}
                  onOpenArtifact={onOpenArtifact}
                  onOpenFile={onOpenFile}
                  onOpenWorkspaceFile={onOpenWorkspaceFile}
                  resolveWorkspaceImage={resolveWorkspaceImage}
                  workspaceRoot={workspaceRoot}
                  resolveSourceHref={resolveSourceHref}
                  resolveSourceAction={resolveSourceAction}
                  onOpenImage={onOpenImage}
                  interactionBindings={
                    isToolUIPart(part) ? interactionController?.bindingsFor(message.id, part.toolCallId) : undefined
                  }
                  interactionResponseState={
                    isToolUIPart(part)
                      ? interactionController?.responseStateFor(message.id, part.toolCallId)
                      : undefined
                  }
                  interactionController={interactionController}
                />
              ),
          )}
          {showFooter && !isUser && !streaming && (
            <StableSources
              sources={sources}
              resolveSourceHref={resolveSourceHref}
              resolveSourceAction={resolveSourceAction}
            />
          )}
          {showFooter && !isUser && message.metadata?.status === "failed" ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
            >
              本次生成失败，已保留此前完成的内容。
            </div>
          ) : null}
          {showFooter && !isUser && message.metadata?.status === "cancelled" ? (
            <div className="rounded-md border px-3 py-2 text-sm text-muted-foreground">本次生成已停止。</div>
          ) : null}
        </MessageContent>
        {showFooter && editing ? (
          <form
            className="w-full space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!editText.trim() || !onEditMessage || actionBusy) return;
              setActionBusy(true);
              setActionError(null);
              void onEditMessage(message.id, editedMessageParts(message.parts, editText))
                .then(() => setEditing(false))
                .catch((error: unknown) => setActionError(error instanceof Error ? error.message : "编辑失败"))
                .finally(() => setActionBusy(false));
            }}
          >
            <label className="sr-only" htmlFor={`edit-${message.id}`}>
              编辑消息
            </label>
            <textarea
              id={`edit-${message.id}`}
              value={editText}
              onChange={(event) => setEditText(event.target.value)}
              className="min-h-24 w-full resize-y rounded-lg border bg-background px-3 py-2 text-sm"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" disabled={actionBusy} onClick={() => setEditing(false)}>
                <XIcon />
                取消
              </Button>
              <Button type="submit" size="sm" disabled={actionBusy || !editText.trim()}>
                {actionBusy ? <Spinner /> : <SaveIcon />}
                保存并重新生成
              </Button>
            </div>
          </form>
        ) : null}
        {showFooter &&
        !streaming &&
        (copyText ||
          (message.role === "assistant" && onFeedback) ||
          onEditMessage ||
          onRegenerate ||
          onFork ||
          (branch && onSelectBranch)) ? (
          <MessageToolbar
            className={cn(
              "mt-1 w-fit max-w-full flex-wrap gap-1",
              isUser ? "self-end justify-end" : "self-start justify-start",
            )}
          >
            <MessageActions className="flex-wrap">
              {copyText ? (
                <MessageAction
                  tooltip={copied ? "已复制" : "复制消息"}
                  label={copied ? "已复制" : "复制消息"}
                  onClick={() => {
                    setActionError(null);
                    void copyMessageText(copyText)
                      .then(() => {
                        setCopied(true);
                        if (copyResetRef.current !== null) window.clearTimeout(copyResetRef.current);
                        copyResetRef.current = window.setTimeout(() => setCopied(false), 1500);
                      })
                      .catch(() => setActionError("复制失败，请重试"));
                  }}
                >
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </MessageAction>
              ) : null}
              {isUser && onEditMessage ? (
                <MessageAction
                  tooltip="编辑消息"
                  label="编辑消息"
                  disabled={busy || actionBusy}
                  onClick={() => {
                    setActionError(null);
                    setEditing(true);
                  }}
                >
                  <PencilIcon />
                </MessageAction>
              ) : null}
              {message.role === "assistant" &&
                onFeedback &&
                (["up", "down"] as const).map((value) => {
                  const label = value === "up" ? "点赞" : "点踩";
                  return (
                    <MessageAction
                      key={value}
                      label={label}
                      tooltip={rating === value ? `取消${label}` : label}
                      aria-pressed={rating === value}
                      disabled={feedbackBusy}
                      className={cn(rating === value && "bg-accent text-accent-foreground")}
                      onClick={async () => {
                        setFeedbackBusy(true);
                        setActionError(null);
                        try {
                          await onFeedback(message.id, rating === value ? null : value);
                        } catch {
                          setActionError("评价保存失败，请重试");
                        } finally {
                          setFeedbackBusy(false);
                        }
                      }}
                    >
                      {value === "up" ? <ThumbsUpIcon /> : <ThumbsDownIcon />}
                    </MessageAction>
                  );
                })}
              {!isUser && onRegenerate ? (
                <MessageAction
                  tooltip="重新生成"
                  label="重新生成"
                  disabled={busy || actionBusy}
                  onClick={() => {
                    setActionBusy(true);
                    setActionError(null);
                    void onRegenerate(message.id)
                      .catch((error: unknown) =>
                        setActionError(error instanceof Error ? error.message : "重新生成失败"),
                      )
                      .finally(() => setActionBusy(false));
                  }}
                >
                  {actionBusy ? <Spinner /> : <RefreshCwIcon />}
                </MessageAction>
              ) : null}
              {!isUser && onFork ? (
                <ChatCheckpoint messageId={message.id} disabled={busy || actionBusy} onFork={onFork} />
              ) : null}
            </MessageActions>
            {branch && onSelectBranch ? (
              <BranchSelector
                branch={branch}
                busy={busy || actionBusy}
                onSelect={async (leafMessageId) => {
                  setActionBusy(true);
                  setActionError(null);
                  try {
                    await onSelectBranch(leafMessageId);
                  } catch (error) {
                    setActionError(error instanceof Error ? error.message : "切换候选失败");
                  } finally {
                    setActionBusy(false);
                  }
                }}
              />
            ) : null}
          </MessageToolbar>
        ) : null}
        {showFooter && actionError ? (
          <p role="alert" className={cn("text-xs text-destructive", isUser && "text-right")}>
            {actionError}
          </p>
        ) : null}
      </div>
    </AiMessage>
  );
}

type MessageViewProjection = {
  visibleParts: ReturnType<typeof visibleMessageParts>;
  copyText: string;
  sources: SourceItem[];
  imageRefs: Array<ImagePreviewRef & { partIndex: number }>;
};

const messageViewProjectionCache = new WeakMap<ChatUIMessage, MessageViewProjection>();

function messageViewProjection(message: ChatUIMessage): MessageViewProjection {
  const cached = messageViewProjectionCache.get(message);
  if (cached) return cached;
  const urls = new Set<string>();
  const projection: MessageViewProjection = {
    visibleParts: visibleMessageParts(message.parts),
    copyText: message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
      .trim(),
    sources: message.parts.flatMap((part): SourceItem[] => {
      if (part.type === "source-document") return [part];
      if (part.type !== "source-url" || urls.has(part.url)) return [];
      urls.add(part.url);
      return [part];
    }),
    imageRefs: message.parts.flatMap((part, index): MessageViewProjection["imageRefs"] => {
      if (part.type === "data-file" && part.data.media_type.startsWith("image/")) {
        return [
          {
            fileId: part.data.file_id,
            version: part.data.etag,
            workspacePath: part.data.workspace_path ?? undefined,
            filename: part.data.filename,
            partIndex: index,
          },
        ];
      }
      if ((!isFileUIPart(part) && !isReasoningFileUIPart(part)) || !part.mediaType.startsWith("image/")) return [];
      const fileId = conversationFileIdFromFilePart(part) ?? undefined;
      const documentId = documentIdFromFilePart(part) ?? undefined;
      const inlineUrl = inlineImageUrl(part);
      const workspacePath = isFileUIPart(part) ? workspaceFileRef(part) : undefined;
      return documentId || fileId || inlineUrl || workspacePath
        ? [
            {
              documentId,
              fileId,
              inlineUrl,
              workspacePath,
              filename: "filename" in part ? part.filename : undefined,
              partIndex: index,
            },
          ]
        : [];
    }),
  };
  messageViewProjectionCache.set(message, projection);
  return projection;
}

function TurnDuration({ durationMs }: { durationMs?: number }) {
  if (durationMs === undefined || !Number.isSafeInteger(durationMs) || durationMs < 0) return null;
  return <p className="text-sm text-muted-foreground">用时 {formatTurnDuration(durationMs)}</p>;
}

function formatTurnDuration(durationMs: number): string {
  const seconds = Math.floor(durationMs / 1000);
  if (seconds === 0) return "不到 1 秒";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder === 0 ? `${minutes} 分钟` : `${minutes} 分 ${remainder} 秒`;
}

function editedMessageParts(parts: ChatUIMessage["parts"], text: string): ChatUIMessage["parts"] {
  let replaced = false;
  const next: ChatUIMessage["parts"] = [];
  for (const part of parts) {
    if (part.type !== "text") {
      next.push(part);
      continue;
    }
    if (replaced) continue;
    replaced = true;
    next.push({ ...part, text, state: undefined, citations: undefined });
  }
  if (!replaced) next.unshift({ type: "text", text });
  return next;
}

function BranchSelector({
  branch,
  busy,
  onSelect,
}: {
  branch: MessageBranchGroup;
  busy: boolean;
  onSelect: (leafMessageId: string) => Promise<void>;
}) {
  const selectedIndex = Math.max(
    0,
    branch.candidates.findIndex((candidate) => candidate.message_id === branch.selected_message_id),
  );
  return (
    <MessageBranch
      className="w-fit shrink-0"
      currentBranch={selectedIndex}
      totalBranches={branch.candidates.length}
      onBranchChange={(index) => {
        const candidate = branch.candidates[index];
        if (!candidate || candidate.message_id === branch.selected_message_id) return;
        void onSelect(candidate.leaf_message_id);
      }}
    >
      <MessageBranchSelector aria-label="消息候选">
        <MessageBranchPrevious disabled={busy} />
        <MessageBranchPage />
        <MessageBranchNext disabled={busy} />
      </MessageBranchSelector>
    </MessageBranch>
  );
}

async function copyMessageText(text: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Some embedded browsers expose the API but deny permission to write.
    }
  }
  const previousFocus = document.activeElement;
  const selection = document.getSelection();
  const ranges = Array.from({ length: selection?.rangeCount ?? 0 }, (_, i) => selection!.getRangeAt(i).cloneRange());
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand("copy")) throw new Error("复制失败");
  } finally {
    field.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
    if (selection && ranges.length) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}

function partKey(messageId: string, part: ChatUIMessage["parts"][number], index: number) {
  if (isToolUIPart(part)) {
    return `${messageId}-${part.toolCallId}`;
  }
  if (part.type === "reasoning" && part.id) {
    return `${messageId}-${part.id}`;
  }
  return `${messageId}-${part.type}-${index}`;
}
