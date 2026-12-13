import { Subagent, SubagentContent, SubagentHeader } from "@repo/ai-elements";
import { Button } from "@repo/design-system";
import { replaceEqualDeep } from "@tanstack/react-query";
import { useMemo, useState } from "react";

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
      const messages = [...opening];
      let first = true;
      for (const message of child?.frame?.messages ?? []) {
        if (message.metadata?.fork) continue;
        if (!first || message.role !== "user") messages.push(message);
        first = false;
      }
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
  return messages.map((message) => (
    <ChatMessageView
      key={message.id}
      {...fileHost}
      message={message}
      showHeader={false}
      showFooter={false}
      conversationId={conversationId}
      delegatedParentSessionId={childSessionId}
      streaming={message.metadata?.status === "streaming"}
      busy={false}
    />
  ));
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
