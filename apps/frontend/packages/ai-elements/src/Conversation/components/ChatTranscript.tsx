import { Button } from "@repo/design-system";
import { cn } from "@repo/shared";
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownIcon } from "lucide-react";
import { type ReactNode, type Ref, memo, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useTranscriptHistory, type TranscriptPage } from "../hooks/useTranscriptHistory";
import type { ChatUIMessage } from "../lib/chat-message";
import { ChatMessageRow, type ChatMessageRowProps, type ChatMessageViewProps } from "./ChatMessageView";
import { useExpandedBlocks } from "./message-blocks";
import { ThinkingStatus } from "./ThinkingStatus";
import { createTranscriptIndex, type TranscriptRow } from "./transcript-rows";

export type ChatTranscriptHandle = { scrollToEnd: () => void };

type ChatTranscriptProps = Pick<
  ChatMessageViewProps,
  | "conversationId"
  | "onOpenArtifact"
  | "onOpenFile"
  | "onOpenWorkspaceFile"
  | "resolveWorkspaceImage"
  | "workspaceRoot"
  | "resolveSourceHref"
  | "resolveSourceAction"
  | "onSelectBranch"
  | "onEditMessage"
  | "onRegenerate"
  | "interactionController"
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
  runtimeFeedback?: "progress" | "failure";
  footer?: ReactNode;
};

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

// Stable historical rows can skip the measuring wrapper as well as the body.
const VirtualTranscriptRow = memo(function VirtualTranscriptRow({
  row,
  index,
  measureElement,
  footer,
  ...messageProps
}: Omit<ChatMessageRowProps, "message" | "block" | "insideGroup" | "showHeader" | "showFooter"> & {
  row: TranscriptRow;
  index: number;
  measureElement: Ref<HTMLDivElement>;
  footer?: ReactNode;
}) {
  return (
    <div
      ref={measureElement}
      data-index={index}
      data-message-id={row.kind === "message" ? row.message.id : undefined}
      className={cn(
        "absolute top-0 left-0 w-full px-4",
        (row.kind !== "message" || row.showFooter) && "pb-3",
        row.kind === "message" && row.showHeader && (row.message.role === "assistant" ? "pt-2" : "pt-6"),
      )}
    >
      {row.kind === "loading" ? (
        <EmptyState title="加载中" description="正在读取会话..." />
      ) : row.kind === "empty" ? (
        <EmptyState title="开始对话" description="输入你的问题，或粘贴、拖入文件开始。" />
      ) : row.kind === "footer" ? (
        footer
      ) : row.kind === "pending" || row.pending ? (
        <ThinkingStatus reasoning={row.kind === "message" ? row.reasoning : undefined} />
      ) : (
        <ChatMessageRow
          {...messageProps}
          message={row.message}
          block={row.block}
          insideGroup={row.insideGroup}
          showHeader={row.showHeader}
          showFooter={row.showFooter}
        />
      )}
    </div>
  );
});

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
  runtimeFeedback,
  footer,
  ...messageProps
}: ChatTranscriptProps) {
  const history = useTranscriptHistory(conversationId, historyCursor, readHistory);
  const busy = runActive || status === "streaming" || status === "submitted";
  const lastMessage = messages.at(-1);
  const branchBySelectedMessage = useMemo(
    () => new Map([...history.branches, ...branches].map((branch) => [branch.selected_message_id, branch] as const)),
    [branches, history.branches],
  );
  const projectRows = useMemo(() => createTranscriptIndex(), []);
  const { opened, toggle } = useExpandedBlocks(conversationId);
  const showPending = busy && !runtimeFeedback;
  const rows = useMemo(
    () => projectRows(history.messages, messages, { busy: showPending, loading, footer: Boolean(footer), opened }),
    [projectRows, history.messages, messages, showPending, loading, footer, opened],
  );
  const viewportRef = useRef<HTMLDivElement>(null);
  const lastScrollTopRef = useRef(0);
  const [atEnd, setAtEnd] = useState(true);
  const [readingDetails, setReadingDetails] = useState(false);
  const virtualizer = useVirtualizer({
    count: rows.count,
    getScrollElement: () => viewportRef.current,
    estimateSize: (index) => (rows.at(index)?.kind === "message" ? 120 : 64),
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : 120;
    },
    getItemKey: rows.getItemKey,
    initialRect: { width: 768, height: 800 },
    observeElementRect: (instance, callback) =>
      observeElementRect(instance, (rect) => {
        // A growing composer shrinks the viewport without resizing a message.
        // The DOM already reports the new height, while scrollRect still holds the previous one.
        const lostHeight = (instance.scrollRect?.height ?? 0) - rect.height;
        const follow =
          rect.height > 0 &&
          lostHeight > 0 &&
          instance.options.anchorTo === "end" &&
          instance.isAtEnd(lostHeight + instance.options.scrollEndThreshold);
        callback(rect.width || rect.height ? rect : { width: 768, height: 800 });
        if (follow) instance.scrollToEnd({ behavior: "instant" });
      }),
    // Both opening and closing a disclosure resize content below the reader.
    // Neither is an appended message or a request to follow the end.
    // A height transition can cross the end threshold on several consecutive
    // frames. Measurement alone must not resume end anchoring mid-transition.
    anchorTo: readingDetails ? "start" : "end",
    followOnAppend: "instant",
    scrollEndThreshold: 80,
    paddingStart: 24,
    overscan: 6,
    directDomUpdates: true,
    onChange: (instance) => setAtEnd(instance.isAtEnd()),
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
        role="region"
        aria-label="会话消息"
        tabIndex={0}
        className="scrollbar-none size-full min-h-0 min-w-0 overflow-y-auto overscroll-contain [overflow-anchor:none] outline-none [&::-webkit-scrollbar]:hidden forced-colors:focus-visible:outline-2 forced-colors:focus-visible:-outline-offset-2"
        onClickCapture={(event) => {
          if (!(event.target instanceof Element)) return;
          if (!event.target.closest("button[aria-expanded]:not([aria-haspopup]), details > summary")) return;
          virtualizer.cancelScroll();
          setReadingDetails(true);
        }}
        onBlurCapture={() => {
          setReadingDetails(false);
        }}
        onScroll={(event) => {
          setReadingDetails(false);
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
            const row = rows.at(virtualItem.index);
            if (!row) return null;
            return (
              <VirtualTranscriptRow
                key={virtualItem.key}
                measureElement={virtualizer.measureElement}
                index={virtualItem.index}
                row={row}
                footer={row.kind === "footer" ? footer : undefined}
                {...messageProps}
                onToggleBlock={toggle}
                conversationId={conversationId}
                failureInComposer={
                  runtimeFeedback === "failure" &&
                  row.kind === "message" &&
                  row.showFooter &&
                  row.message === lastMessage
                }
                streaming={busy && row.kind === "message" && row.message === lastMessage}
                branch={
                  row.kind === "message" && row.showFooter ? branchBySelectedMessage.get(row.message.id) : undefined
                }
                rating={row.kind === "message" && row.showFooter ? ratings?.[row.message.id] : undefined}
                busy={busy}
              />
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
          size="icon-sm"
          variant="outline"
          className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full shadow-sm"
          aria-label="回到底部"
          onClick={() => virtualizer.scrollToEnd({ behavior: "smooth" })}
        >
          <ArrowDownIcon className="size-4" />
        </Button>
      )}
    </div>
  );
});
