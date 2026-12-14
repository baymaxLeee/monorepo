import { Subagent, SubagentContent, SubagentHeader } from "@repo/ai-elements";
import { Button } from "@repo/design-system";
import { replaceEqualDeep } from "@tanstack/react-query";
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import { useLayoutEffect, useMemo, useRef, useState } from "react";

import type { ChildStreamSnapshot } from "../lib/agent-tree-stream";
import type { ChatUIMessage } from "../lib/chat-message";
import { useChildStream } from "./AgentTreeView";
import type { MessageFileHost } from "./ChatFileTag";
import { ChatMessageView } from "./ChatMessageView";
import { isExecutionRequest } from "./SessionApproval";

const taskStates = {
  dispatched: { status: "pending", statusLabel: "已派发" },
  working: { status: "running", statusLabel: "运行中" },
  waiting: { status: "pending", statusLabel: "等待批准" },
  completed: { status: "completed", statusLabel: "已完成" },
  cancelled: { status: "cancelled", statusLabel: "已取消" },
  failed: { status: "failed", statusLabel: "失败" },
  disconnected: { status: "failed", statusLabel: "连接中断" },
  offline: { status: "failed", statusLabel: "连接中断" },
  ended: { statusLabel: "已结束" },
} as const;

function taskState(child: ChildStreamSnapshot | undefined, cloudError?: string) {
  const frame = child?.frame;
  if (child?.error || (cloudError && frame?.status === "working")) return "disconnected";
  if (cloudError && !frame) return "offline";
  if (!frame) return "dispatched";
  if (frame.status === "working" && frame.interactionBindings.some(isExecutionRequest)) return "waiting";
  return frame.status;
}

type TaskIdentity = { conversationId: string; taskId: string; parentSessionId?: string; fileHost?: MessageFileHost };

// Both hosts send complete child snapshots. Share unchanged parts only while
// this transcript is visible, without retaining previous frame histories.
function childTranscriptSelector(taskId: string, assignment?: string) {
  // The tool input is the readable opening message, even before the first frame.
  // Keep its identity across snapshots and never show the framework prompt.
  const opening: ChatUIMessage[] = assignment
    ? [{ id: taskId, role: "user", parts: [{ type: "text", text: assignment }] }]
    : [];
  let last: ChildStreamSnapshot | undefined;
  let view: { messages: ChatUIMessage[]; childSessionId?: string } = { messages: opening };
  return (child?: ChildStreamSnapshot) => {
    if (child !== last) {
      last = child;
      const messages = [...opening, ...(child?.frame?.messages ?? [])];
      view = replaceEqualDeep(view, { messages, childSessionId: child?.frame?.childSessionId });
    }
    return view;
  };
}

function ChildTranscript({
  conversationId,
  taskId,
  parentSessionId,
  assignment,
  fileHost,
}: TaskIdentity & { assignment?: string }) {
  const selectMessages = useMemo(() => childTranscriptSelector(taskId, assignment), [taskId, assignment]);
  const { messages, childSessionId } = useChildStream(taskId, parentSessionId, selectMessages);
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<HTMLElement | null>();
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const next = container.closest<HTMLElement>('[data-slot="conversation-virtual-viewport"]');
    setViewport(next);
    if (!next) return;
    const updateMargin = () => {
      const margin = container.getBoundingClientRect().top - next.getBoundingClientRect().top + next.scrollTop;
      setScrollMargin((current) => (current === margin ? current : margin));
    };
    updateMargin();
    next.addEventListener("scroll", updateMargin, { passive: true });
    const observer = globalThis.ResizeObserver ? new ResizeObserver(updateMargin) : undefined;
    observer?.observe(container);
    observer?.observe(next);
    return () => {
      next.removeEventListener("scroll", updateMargin);
      observer?.disconnect();
    };
  }, []);
  const shouldWindow = messages.length > 20;
  const virtualized = shouldWindow && viewport !== null && viewport !== undefined;
  const virtualizer = useVirtualizer({
    count: virtualized ? messages.length : 0,
    getScrollElement: () => viewport ?? null,
    estimateSize: () => 120,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : 120;
    },
    getItemKey: (index) => messages[index]?.id ?? index,
    overscan: 5,
    scrollMargin,
    initialRect: { width: 640, height: 800 },
    observeElementRect: (instance, callback) =>
      observeElementRect(instance, (rect) => callback(rect.width || rect.height ? rect : { width: 640, height: 800 })),
  });
  const renderMessage = (message: ChatUIMessage) => (
    <ChatMessageView
      {...fileHost}
      message={message}
      showHeader={false}
      showFooter={false}
      conversationId={conversationId}
      delegatedParentSessionId={childSessionId}
      streaming={message.metadata?.status === "streaming"}
      busy={false}
    />
  );
  return (
    <div ref={containerRef} className="relative min-w-0" data-slot="delegated-transcript">
      {shouldWindow && viewport === undefined ? (
        <div aria-hidden="true" style={{ height: messages.length * 120 }} />
      ) : virtualized ? (
        <div style={{ height: Math.max(0, virtualizer.getTotalSize() - scrollMargin) }}>
          {virtualizer.getVirtualItems().map((item) => {
            const message = messages[item.index];
            if (!message) return null;
            return (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                data-child-message-id={message.id}
                className="absolute top-0 left-0 w-full pb-2"
                style={{ transform: `translateY(${item.start - scrollMargin}px)` }}
              >
                {renderMessage(message)}
              </div>
            );
          })}
        </div>
      ) : (
        messages.map((message) => (
          <div key={message.id} data-child-message-id={message.id}>
            {renderMessage(message)}
          </div>
        ))
      )}
    </div>
  );
}

function ConnectionError({ taskId, parentSessionId }: Pick<TaskIdentity, "taskId" | "parentSessionId">) {
  const child = useChildStream(taskId, parentSessionId, (snapshot) => snapshot);
  if (!child?.error) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-destructive">
        {child.error}
      </p>
      <Button type="button" size="sm" variant="outline" onClick={child.retry}>
        重新连接
      </Button>
    </div>
  );
}

export function ChatDelegatedTask({ name, message, ...task }: TaskIdentity & { name: string; message?: string }) {
  const phase = useChildStream(task.taskId, task.parentSessionId, taskState);
  const [expanded, setExpanded] = useState<boolean>();
  const open =
    expanded ?? (phase === "working" || phase === "waiting" || phase === "disconnected" || phase === "failed");
  return (
    <Subagent open={open} onOpenChange={setExpanded}>
      <SubagentHeader name={name} {...taskStates[phase]} />
      <SubagentContent className="text-foreground" onFocusCapture={() => setExpanded(true)}>
        {open && <ChildTranscript {...task} assignment={message} />}
        {open && phase === "disconnected" && <ConnectionError {...task} />}
      </SubagentContent>
    </Subagent>
  );
}
