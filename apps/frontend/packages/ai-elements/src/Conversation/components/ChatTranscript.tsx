import { Button, Spinner } from "@repo/design-system";
import { cn } from "@repo/shared";
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import { isToolUIPart } from "ai";
import {
  type ReactNode,
  type Ref,
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useTranscriptHistory, type TranscriptPage } from "../hooks/useTranscriptHistory";
import type { ChatUIMessage } from "../lib/chat-message";
import { ChatMessageView, type ChatMessageViewProps } from "./ChatMessageView";
import { visibleMessageParts } from "./ChatPlanState";

const VirtualChatMessageView = memo(ChatMessageView);

export type ChatTranscriptHandle = { scrollToEnd: () => void };

type ChatTranscriptProps = Pick<
  ChatMessageViewProps,
  | "conversationId"
  | "onOpenArtifact"
  | "onOpenFile"
  | "onOpenWorkspaceFile"
  | "workspaceRoot"
  | "resolveSourceHref"
  | "resolveSourceAction"
  | "onSelectBranch"
  | "onEditMessage"
  | "onRegenerate"
  | "onAnswerClientTool"
  | "onToolApproval"
  | "onFeedback"
  | "onFork"
> & {
  historyCursor?: string | null;
  readHistory?: (cursor: string, signal: AbortSignal) => Promise<TranscriptPage>;
  ratings?: Record<string, NonNullable<ChatMessageViewProps["rating"]>>;
  messages: ChatUIMessage[];
  status: "submitted" | "streaming" | "ready" | "error";
  runActive?: boolean;
  loading: boolean;
  branches: NonNullable<ChatMessageViewProps["branch"]>[];
  scrollRef?: Ref<ChatTranscriptHandle>;
  footer?: ReactNode;
};

type MessageRow = {
  kind: "message";
  key: string;
  message: ChatUIMessage;
  partIndex?: number;
  pending: boolean;
  showHeader: boolean;
  showFooter: boolean;
  turnStart: boolean;
};

type TranscriptRow =
  | MessageRow
  | { kind: "loading"; key: string; turnStart?: boolean }
  | { kind: "empty"; key: string; turnStart?: boolean }
  | { kind: "pending"; key: string; turnStart?: boolean }
  | { kind: "footer"; key: string; turnStart?: boolean };

function isPendingAssistantMessage(message: ChatUIMessage | undefined) {
  if (message?.role !== "assistant") return false;
  return message.parts.every((part) => {
    if (part.type === "text" || part.type === "reasoning") return !part.text.trim();
    return part.type === "step-start";
  });
}

function ThinkingStatus() {
  return (
    <div className="flex items-center gap-2 py-2 text-sm text-muted-foreground" role="status" aria-live="polite">
      <Spinner aria-hidden="true" />
      正在思考…
    </div>
  );
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex size-full flex-col items-center justify-center gap-3 p-8 text-center">
      <div className="space-y-1">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}

function partRowKey(message: ChatUIMessage, index: number) {
  const part = message.parts[index];
  if (!part) return `${message.id}:empty:${index}`;
  if (isToolUIPart(part)) return `${message.id}:tool:${part.toolCallId}`;
  if (part.type === "reasoning" && part.id) return `${message.id}:reasoning:${part.id}`;
  return `${message.id}:${part.type}:${index}`;
}

function messageRows(message: ChatUIMessage, previous: ChatUIMessage | undefined, pending: boolean): MessageRow[] {
  if (pending || message.role !== "assistant") {
    return [
      {
        kind: "message",
        key:
          previous?.role === "user" && message.role === "assistant" ? `reply:${previous.id}` : `message:${message.id}`,
        message,
        pending,
        showHeader: true,
        showFooter: true,
        turnStart: true,
      },
    ];
  }
  const partIndexes = visibleMessageParts(message.parts).flatMap((part, index) => (part ? [index] : []));
  if (partIndexes.length === 0) partIndexes.push(-1);
  return partIndexes.map((partIndex, rowIndex) => ({
    kind: "message",
    key:
      rowIndex === 0 && previous?.role === "user"
        ? `reply:${previous.id}`
        : partIndex < 0
          ? `message:${message.id}:footer`
          : partRowKey(message, partIndex),
    message,
    partIndex: partIndex < 0 ? undefined : partIndex,
    pending: false,
    showHeader: rowIndex === 0,
    showFooter: rowIndex === partIndexes.length - 1,
    turnStart: rowIndex === 0,
  }));
}

export const ChatTranscript = memo(function ChatTranscript({
  conversationId,
  historyCursor = null,
  readHistory,
  messages,
  status,
  runActive = false,
  loading,
  branches,
  ratings,
  scrollRef,
  footer,
  ...messageProps
}: ChatTranscriptProps) {
  const history = useTranscriptHistory(conversationId, historyCursor, readHistory);
  const transcriptMessages = useMemo(() => [...history.messages, ...messages], [history.messages, messages]);
  const busy = runActive || status === "streaming" || status === "submitted";
  const lastMessage = messages.at(-1);
  const pendingAssistantId = busy && isPendingAssistantMessage(lastMessage) ? lastMessage?.id : undefined;
  const branchBySelectedMessage = useMemo(
    () => new Map([...history.branches, ...branches].map((branch) => [branch.selected_message_id, branch] as const)),
    [branches, history.branches],
  );
  const rows = useMemo<TranscriptRow[]>(() => {
    if (loading && transcriptMessages.length === 0)
      return [{ kind: "loading", key: "loading" } satisfies TranscriptRow];
    if (transcriptMessages.length === 0) return [{ kind: "empty", key: "empty" } satisfies TranscriptRow];
    const projected: TranscriptRow[] = transcriptMessages.flatMap((message, index) =>
      messageRows(message, transcriptMessages[index - 1], message.id === pendingAssistantId),
    );
    if (busy && lastMessage?.role === "user")
      projected.push({ kind: "pending", key: `reply:${lastMessage.id}`, turnStart: false });
    if (footer) projected.push({ kind: "footer", key: "transcript-footer", turnStart: true });
    return projected;
  }, [busy, footer, lastMessage, loading, pendingAssistantId, transcriptMessages]);
  const viewportRef = useRef<HTMLDivElement>(null);
  const lastScrollTopRef = useRef(0);
  const [atEnd, setAtEnd] = useState(true);
  const getItemKey = useCallback((index: number) => rows[index]?.key ?? `missing:${index}`, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: (index) => (rows[index]?.kind === "message" ? 120 : 64),
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : 120;
    },
    getItemKey,
    initialRect: { width: 768, height: 800 },
    observeElementRect: (instance, callback) =>
      observeElementRect(instance, (rect) => callback(rect.width || rect.height ? rect : { width: 768, height: 800 })),
    anchorTo: "end",
    followOnAppend: "instant",
    scrollEndThreshold: 80,
    paddingStart: 24,
    paddingEnd: 24,
    overscan: 6,
    directDomUpdates: true,
    onChange: (instance) => setAtEnd((current) => (current === instance.isAtEnd() ? current : instance.isAtEnd())),
  });
  useImperativeHandle(scrollRef, () => ({ scrollToEnd: () => virtualizer.scrollToEnd({ behavior: "instant" }) }), [
    virtualizer,
  ]);
  useLayoutEffect(() => virtualizer.scrollToEnd(), [conversationId, virtualizer]);
  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div className="relative min-h-0 flex-1 basis-0 overflow-hidden">
      <div
        ref={viewportRef}
        data-slot="conversation-virtual-viewport"
        tabIndex={0}
        className="scrollbar-none size-full min-h-0 min-w-0 overflow-y-auto overscroll-contain [overflow-anchor:none] outline-none forced-colors:focus-visible:outline-2 forced-colors:focus-visible:-outline-offset-2"
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop;
          const movingUp = top < lastScrollTopRef.current;
          lastScrollTopRef.current = top;
          if (movingUp && top >= 0 && top < 400 && history.hasOlder) history.loadOlder();
        }}
        onWheel={() => virtualizer.cancelScroll()}
        onTouchStart={() => virtualizer.cancelScroll()}
        onKeyDown={(event) => {
          if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key))
            virtualizer.cancelScroll();
        }}
      >
        <div ref={virtualizer.containerRef} className="relative mx-auto w-full max-w-3xl">
          {virtualItems.map((virtualItem) => {
            const row = rows[virtualItem.index];
            if (!row) return null;
            return (
              <div
                key={virtualItem.key}
                ref={virtualizer.measureElement}
                data-index={virtualItem.index}
                data-message-id={row.kind === "message" ? row.message.id : undefined}
                className={cn("absolute top-0 left-0 w-full px-4 pb-3", row.turnStart && "pt-5")}
              >
                {row.kind === "loading" ? (
                  <EmptyState title="加载中" description="正在读取会话..." />
                ) : row.kind === "empty" ? (
                  <EmptyState title="开始对话" description="输入你的问题，或粘贴、拖入文件开始。" />
                ) : row.kind === "pending" ? (
                  <ThinkingStatus />
                ) : row.kind === "footer" ? (
                  footer
                ) : row.pending ? (
                  <ThinkingStatus />
                ) : (
                  <VirtualChatMessageView
                    {...messageProps}
                    message={row.message}
                    partIndex={row.partIndex}
                    showHeader={row.showHeader}
                    showFooter={row.showFooter}
                    conversationId={conversationId}
                    streaming={busy && row.message === lastMessage}
                    branch={row.showFooter ? branchBySelectedMessage.get(row.message.id) : undefined}
                    rating={row.showFooter ? ratings?.[row.message.id] : undefined}
                    onAnswerClientTool={row.message === lastMessage ? messageProps.onAnswerClientTool : undefined}
                    onToolApproval={row.message === lastMessage ? messageProps.onToolApproval : undefined}
                    busy={busy}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
      {(history.loadingOlder || history.error) && (
        <div
          role={history.error ? "alert" : "status"}
          className={cn(
            "absolute top-2 left-1/2 -translate-x-1/2 rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground",
            history.error && "text-destructive",
          )}
        >
          {history.error ?? "正在读取更早的消息…"}
          {history.error && (
            <Button
              type="button"
              size="sm"
              variant="link"
              className="h-auto px-1 py-0 text-xs text-destructive"
              aria-label="重试读取历史"
              onClick={history.loadOlder}
            >
              重试
            </Button>
          )}
        </div>
      )}
      {!atEnd && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full"
          aria-label="回到底部"
          onClick={() => virtualizer.scrollToEnd({ behavior: "smooth" })}
        >
          回到底部
        </Button>
      )}
    </div>
  );
});
