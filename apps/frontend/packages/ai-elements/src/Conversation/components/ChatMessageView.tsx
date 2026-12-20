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
import { Button, Spinner } from "@repo/design-system";
import { Textarea } from "@repo/design-system/shadcn/textarea";
import { TraceCollapsible, TraceCollapsibleTrigger } from "@repo/design-system/shadcn/trace";
import { cn } from "@repo/shared";
import { isFileUIPart, isReasoningFileUIPart, isToolUIPart } from "ai";
import {
  CheckIcon,
  CopyIcon,
  PencilIcon,
  RefreshCwIcon,
  ThumbsUpIcon,
  ThumbsDownIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { InteractionResponseController } from "../hooks/useInteractionResponseController";
import type { MessageRating } from "../hooks/useMessageFeedback";
import type { ChatUIMessage } from "../lib/chat-message";
import { conversationFileIdFromFilePart, documentIdFromFilePart, inlineImageUrl } from "../lib/file-parts";
import { indexMessageFiles, type MessageFiles } from "../lib/message-files";
import { type MessageBranchGroup } from "../lib/product";
import { workspaceFileRef } from "../lib/workspace-file-path";
import { shallowEqualSnapshot, shallowEqualSnapshotList } from "./chat-render-cache";
import { ChatCheckpoint } from "./ChatCheckpoint";
import { Sources } from "./ChatCitedResponse";
import { SummaryFileLinks, type MessageFileHost } from "./ChatFileLink";
import { ChatMessagePart, openMessageImage, type MessageImage } from "./ChatMessagePart";
import { turnParts } from "./turn-parts";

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

export interface ChatMessageViewProps extends MessageFileHost {
  message: ChatUIMessage;
  partIndex?: number;
  expanded?: boolean;
  onToggleTurn?: (id: string) => void;
  showHeader?: boolean;
  showFooter?: boolean;
  failureInComposer?: boolean;
  rating?: MessageRating;
  onFeedback?: (id: string, rating: MessageRating | null) => Promise<void>;
  onFork?: (messageId: string) => Promise<void>;
  conversationId: string;
  delegatedParentSessionId?: string;
  streaming: boolean;
  onOpenArtifact?: (documentId: string) => void;
  resolveSourceHref?: (source: SourceItem) => string | undefined;
  resolveSourceAction?: (source: SourceItem) => (() => Promise<void>) | undefined;
  branch?: MessageBranchGroup;
  onSelectBranch?: (leafMessageId: string) => Promise<void>;
  onEditMessage?: (messageId: string, parts: ChatUIMessage["parts"]) => Promise<void>;
  onRegenerate?: (messageId: string) => Promise<void>;
  interactionController?: InteractionResponseController;
  busy: boolean;
}

export const ChatMessageView = memo(function ChatMessageView({
  message,
  partIndex,
  expanded,
  onToggleTurn,
  showHeader = true,
  showFooter = true,
  failureInComposer,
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
  const notice = message.metadata?.notice;
  const variant = isUser ? "user" : "assistant";
  const [editText, setEditText] = useState<string | null>(null);
  const editing = editText !== null;
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (editing) editorRef.current?.focus();
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      editButtonRef.current?.focus();
    }
  }, [editing]);

  function cancelEdit() {
    restoreFocus.current = true;
    setActionError(null);
    setEditText(null);
  }

  const [actionBusy, setActionBusy] = useState(false);
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyResetRef = useRef<number | null>(null);

  const project = useMemo(() => createStableMessageViewProjection(), []);
  const projection = project(message);
  const { imageRefs, sources, files } = projection;
  const { visible, summary, answer, answerIndex } = turnParts(message);
  const [openTurn, setOpenTurn] = useState<string>();
  const open = expanded ?? openTurn === message.id;
  const collapsed = summary && !open && (showHeader || onToggleTurn !== undefined);
  const visibleParts = collapsed ? summary : visible;
  // Finish metadata can arrive before the active stream or host run has closed.
  const fileLinks =
    !streaming && answerIndex !== undefined && (partIndex === undefined || partIndex === answerIndex) ? (
      <SummaryFileLinks
        parts={answer}
        files={files}
        actions={{
          workspaceRoot,
          onOpenWorkspaceFile,
          onOpenFile,
          onOpenImage: (index) => openMessageImage(conversationId, imageRefs, index),
        }}
      />
    ) : null;
  const text =
    showFooter && !streaming
      ? answer
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
      : "";
  const copyText = text.trim();
  useEffect(
    () => () => {
      if (copyResetRef.current !== null) window.clearTimeout(copyResetRef.current);
    },
    [],
  );

  return (
    <AiMessage from={message.role} className={cn(!isUser && "max-w-full items-stretch")}>
      <div
        data-slot="message-turn-content"
        className={cn(
          "flex min-w-0 flex-col",
          isUser && !editing ? "ml-auto w-fit max-w-[80%] items-end" : "w-full items-stretch",
        )}
      >
        {(!editing || message.parts.some((part) => part.type !== "text")) && (
          <MessageContent
            className={cn(
              isUser ? "block leading-6 pointer-coarse:text-base pointer-coarse:leading-6" : "w-full space-y-3",
            )}
          >
            {showHeader &&
              message.role === "assistant" &&
              (summary ? (
                <TraceCollapsible
                  open={open}
                  onOpenChange={(next) => {
                    if (onToggleTurn) onToggleTurn(message.id);
                    else setOpenTurn(next ? message.id : undefined);
                  }}
                >
                  <TraceCollapsibleTrigger className="type-label min-h-6 gap-2 pointer-coarse:min-h-11">
                    执行过程
                    <TurnDuration durationMs={message.metadata?.durationMs} />
                  </TraceCollapsibleTrigger>
                </TraceCollapsible>
              ) : (
                <TurnDuration durationMs={message.metadata?.durationMs} />
              ))}
            {isUser && delegatedParentSessionId && <span className="sr-only">主 Agent</span>}
            {answerIndex === -1 && fileLinks}
            {(partIndex === undefined ? visibleParts : [visibleParts[partIndex]]).map((part, offset) => {
              const index = partIndex ?? offset;
              return (
                part && (
                  <Fragment key={partKey(message.id, part, index)}>
                    {index === answerIndex && fileLinks}
                    <ChatMessagePart
                      part={part}
                      sources={sources}
                      files={files}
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
                      imageRefs={imageRefs}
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
                  </Fragment>
                )
              );
            })}
            {showFooter && !isUser && !streaming && (
              <StableSources
                sources={sources}
                resolveSourceHref={resolveSourceHref}
                resolveSourceAction={resolveSourceAction}
              />
            )}
            {showFooter && !isUser && notice?.level === "warning" ? (
              <div
                role="status"
                className="flex items-start gap-2 rounded-md bg-warning px-3 py-2 text-sm text-warning-foreground"
              >
                <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span className="whitespace-pre-wrap wrap-anywhere">{notice.message}</span>
              </div>
            ) : showFooter &&
              !isUser &&
              !failureInComposer &&
              (notice?.level === "error" || message.metadata?.status === "failed") ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere text-destructive"
              >
                本次生成失败
                {notice && <span className="ml-2">{notice.message}</span>}
              </div>
            ) : null}
            {showFooter && !isUser && message.metadata?.status === "cancelled" ? (
              <div className="rounded-md border px-3 py-2 text-sm text-muted-foreground">本次生成已停止。</div>
            ) : null}
          </MessageContent>
        )}
        {showFooter && editing ? (
          <form
            className="ml-auto w-full max-w-xl space-y-3 rounded-2xl bg-muted p-3 has-[textarea:focus-visible]:ring-2 has-[textarea:focus-visible]:ring-ring/40"
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing || actionBusy) return;
              event.preventDefault();
              event.stopPropagation();
              cancelEdit();
            }}
            onSubmit={(event) => {
              event.preventDefault();
              if (!editText.trim() || !onEditMessage || busy || actionBusy) return;
              setActionBusy(true);
              setActionError(null);
              void onEditMessage(message.id, editedMessageParts(message.parts, editText))
                .then(() => setEditText(null))
                .catch((error: unknown) => setActionError(error instanceof Error ? error.message : "编辑失败"))
                .finally(() => setActionBusy(false));
            }}
          >
            <label className="sr-only" htmlFor={`edit-${message.id}`}>
              编辑消息
            </label>
            <Textarea
              rows={1}
              id={`edit-${message.id}`}
              ref={editorRef}
              readOnly={actionBusy}
              value={editText}
              onChange={(event) => setEditText(event.target.value)}
              className="min-h-6 resize-none rounded-none border-0 px-1 py-0 leading-relaxed focus-visible:ring-0 pointer-coarse:md:text-base dark:bg-transparent"
            />
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="rounded-full px-4 pointer-coarse:min-h-11"
                disabled={actionBusy}
                onClick={cancelEdit}
              >
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                className="rounded-full px-4 pointer-coarse:min-h-11"
                disabled={busy || actionBusy || !editText.trim()}
              >
                {actionBusy && <Spinner />}
                保存并重新生成
              </Button>
            </div>
          </form>
        ) : null}
        {showFooter &&
        !editing &&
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
            <MessageActions
              className={cn(
                "flex-wrap",
                isUser &&
                  !copied &&
                  "motion-safe:transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/message:opacity-100 pointer-fine:group-focus-within/message:opacity-100",
              )}
            >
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
                  ref={editButtonRef}
                  tooltip="编辑消息"
                  label="编辑消息"
                  disabled={busy || actionBusy}
                  onClick={() => {
                    setActionError(null);
                    setEditText(text);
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
                      onClick={() => {
                        setFeedbackBusy(true);
                        setActionError(null);
                        void onFeedback(message.id, rating === value ? null : value)
                          .catch(() => setActionError("评价保存失败，请重试"))
                          .finally(() => setFeedbackBusy(false));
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
}, sameMessageViewProps);

// Virtualized middle rows render a single part. A tail delta also clones the
// earlier parts, but only citations, file references, the gallery and the heading
// can change their presentation independently of that part.
function sameMessageViewProps(previous: ChatMessageViewProps, next: ChatMessageViewProps) {
  if (previous.message === next.message) return shallowEqualSnapshot(previous, next);
  const index = next.partIndex;
  if (index === undefined || next.showFooter !== false) return false;
  const { message: before, ...previousProps } = previous;
  const { message: after, ...nextProps } = next;
  if (
    before.id !== after.id ||
    before.role !== "assistant" ||
    after.role !== "assistant" ||
    !shallowEqualSnapshot(previousProps, nextProps) ||
    (next.showHeader !== false && before.metadata?.durationMs !== after.metadata?.durationMs)
  )
    return false;
  const a = messageViewProjection(before);
  const b = messageViewProjection(after);
  const left = turnParts(before);
  const right = turnParts(after);
  if (Boolean(left.summary) !== Boolean(right.summary) || index === left.answerIndex || index === right.answerIndex)
    return false;
  const previousPart = left.visible[index];
  const nextPart = right.visible[index];
  return Boolean(
    previousPart &&
    nextPart &&
    shallowEqualSnapshot(previousPart, nextPart) &&
    shallowEqualSnapshotList(a.sources, b.sources) &&
    (nextPart.type !== "text" || shallowEqualSnapshotList(a.files.items, b.files.items)) &&
    shallowEqualSnapshotList(a.imageRefs, b.imageRefs),
  );
}

type MessageViewProjection = {
  files: MessageFiles;
  sources: SourceItem[];
  imageRefs: MessageImage[];
};

const messageViewProjectionCache = new WeakMap<ChatUIMessage, MessageViewProjection>();

export function createStableMessageViewProjection() {
  let previous: MessageViewProjection | undefined;
  return (message: ChatUIMessage) => {
    const next = messageViewProjection(message);
    if (
      previous &&
      shallowEqualSnapshotList(previous.files.items, next.files.items) &&
      shallowEqualSnapshotList(previous.sources, next.sources) &&
      shallowEqualSnapshotList(previous.imageRefs, next.imageRefs)
    ) {
      return previous;
    }
    previous = next;
    return next;
  };
}

function messageViewProjection(message: ChatUIMessage): MessageViewProjection {
  const cached = messageViewProjectionCache.get(message);
  if (cached) return cached;
  const urls = new Set<string>();
  const projection: MessageViewProjection = {
    files: indexMessageFiles(message.parts),
    sources: message.parts.flatMap((part): SourceItem[] => {
      if (part.type === "source-document") return [part];
      if (part.type !== "source-url" || urls.has(part.url)) return [];
      urls.add(part.url);
      return [part];
    }),
    imageRefs: message.parts.flatMap((part, index): MessageViewProjection["imageRefs"] => {
      if (part.type === "data-file" && !part.data.deleted && part.data.media_type.startsWith("image/")) {
        return [
          {
            fileId: part.data.file_id,
            version: part.data.etag,
            workspacePath: part.data.workspace_path,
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
  return (
    <span className="type-label block text-muted-foreground tabular-nums">用时 {formatTurnDuration(durationMs)}</span>
  );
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
