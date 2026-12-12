import { Subagent, SubagentContent, SubagentHeader } from "@repo/ai-elements";
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from "@repo/design-system";
import { replaceEqualDeep } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";

import type { ChildStreamSnapshot } from "../lib/agent-tree-stream";
import type { ChatUIMessage } from "../lib/chat-message";
import { useChildStream } from "./AgentTreeView";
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
  idle: { statusLabel: "空闲" },
  ended: { statusLabel: "已结束" },
} as const;

function taskState(child: ChildStreamSnapshot | undefined, cloudError?: string) {
  const frame = child?.frame;
  if (child?.error || (cloudError && frame?.status === "working")) return "disconnected";
  if (cloudError && !frame) return "offline";
  if (!frame) return "dispatched";
  if (frame.status === "idle") return frame.latestTurnOutcome ?? "idle";
  if (frame.status === "working" && frame.interactionBindings.some(isExecutionRequest)) return "waiting";
  return frame.status;
}

type TaskIdentity = { conversationId: string; taskId: string; parentSessionId?: string };

// Both hosts send complete child snapshots. Share unchanged parts only while
// this transcript is visible, without retaining previous frame histories.
function childTranscriptSelector() {
  let last: ChildStreamSnapshot | undefined;
  let view: { messages: ChatUIMessage[]; childSessionId?: string } = { messages: [] };
  return (child?: ChildStreamSnapshot) => {
    if (child !== last) {
      last = child;
      const own = child?.frame?.messages.filter((message) => !message.metadata?.fork) ?? [];
      // The first child turn opens with a framework assignment. The matching
      // spawn input supplies its readable text. Keep subsequent parent mail.
      if (own[0]?.role === "user") own.shift();
      view = replaceEqualDeep(view, { messages: own, childSessionId: child?.frame?.childSessionId });
    }
    return view;
  };
}

function TaskInstructions({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex cursor-pointer items-center gap-1 rounded-md text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11">
        {title}
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ChildTranscript({ conversationId, taskId, parentSessionId }: TaskIdentity) {
  const selectMessages = useMemo(() => childTranscriptSelector(), []);
  const { messages, childSessionId } = useChildStream(taskId, parentSessionId, selectMessages);
  return messages.map((message) => {
    if (message.role === "user" && message.parts.every((part) => part.type === "text")) {
      return (
        <TaskInstructions key={message.id} title="主 Agent 追加说明">
          {message.parts.map((part) => part.text).join("\n")}
        </TaskInstructions>
      );
    }
    return (
      <ChatMessageView
        key={message.id}
        message={message}
        showHeader={false}
        showFooter={false}
        conversationId={conversationId}
        delegatedParentSessionId={childSessionId}
        streaming={message.metadata?.status === "streaming"}
        busy={false}
      />
    );
  });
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
        {open && message && <TaskInstructions title="任务说明">{message}</TaskInstructions>}
        {open && <ChildTranscript {...task} />}
        {open && phase === "disconnected" && <ConnectionError {...task} />}
      </SubagentContent>
    </Subagent>
  );
}
