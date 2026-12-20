import { Subagent, SubagentContent, SubagentHeader } from "@repo/ai-elements";
import { getToolName, type UIMessage } from "ai";
import { CircleStopIcon, Clock3Icon, ListChecksIcon, MessageSquareIcon, RotateCwIcon } from "lucide-react";
import { useId } from "react";

import { parseToolOutcome, toolOutcomePayload } from "../lib/tool-outcome";
import { ChatDelegatedTask } from "./ChatDelegatedTask";
import type { MessageFileHost } from "./ChatFileLink";
import { useToolDisclosure } from "./useToolDisclosure";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function taskAction(name: string, target: string, taskName?: string) {
  switch (name) {
    case "spawn_agent":
      return { name: taskName || "启动子任务" };
    case "send_message":
      return { name: target === "parent" ? "向主 Agent 汇报" : "发送消息", icon: <MessageSquareIcon /> };
    case "followup_task":
      return { name: target ? `继续子任务 ${target}` : "继续子任务", icon: <RotateCwIcon /> };
    case "wait_agent":
      return { name: "等待子任务", icon: <Clock3Icon /> };
    case "list_agents":
      return { name: "查看子任务", icon: <ListChecksIcon /> };
    case "interrupt_agent":
      return { name: "中断子任务", icon: <CircleStopIcon /> };
    default:
      return { name };
  }
}

function actionResult(name: string, status: unknown) {
  if (name === "wait_agent") {
    if (status === "timeout") return "等待超时";
    if (status === "input") return "收到新输入";
    if (status === "activity") return "收到更新";
  }
  if (name === "send_message" && status === "queued") return "已入队";
  if (name === "followup_task" || name === "spawn_agent") return "已派发";
  if (name === "interrupt_agent") {
    if (status === "idle") return "已空闲";
    if (status === "ended") return "已结束";
    if (status === "interrupted") return "已中断";
  }
  return "已完成";
}

function TaskSnapshot({ tasks }: { tasks: unknown[] }) {
  const label = useId();
  if (!tasks.length) return <p>当时没有子任务</p>;
  return (
    <div className="space-y-1">
      <p id={label} className="text-xs text-muted-foreground">
        当时的任务状态
      </p>
      <ul aria-labelledby={label} className="space-y-1">
        {tasks.map((value) => {
          const task = record(value);
          const status = task.status === "working" ? "运行中" : task.status === "ended" ? "已结束" : "空闲";
          return (
            <li key={String(task.taskId)}>
              {String(task.name)} · {status}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function ChatSubagents({
  part,
  conversationId,
  delegatedParentSessionId,
  fileHost,
  errorText,
}: {
  part: ToolPart;
  conversationId?: string;
  delegatedParentSessionId?: string;
  fileHost?: MessageFileHost;
  errorText?: string;
}) {
  const name = getToolName(part);
  const input = record(part.input);
  const result = part.state === "output-available" ? part.output : undefined;
  // Queries return a ToolOutcome. Durable delegation commands return the
  // committed receipt directly, so a dispatch is distinct from child success.
  const outcome = parseToolOutcome(result);
  const output = record(outcome ? toolOutcomePayload(outcome) : result);
  const completed = part.state === "output-available" && !part.preliminary && outcome?.status !== "running";
  const failed = part.state === "output-error" || part.state === "output-denied" || outcome?.ok === false;
  const disclosure = useToolDisclosure(completed || failed);
  const message = typeof input.message === "string" ? input.message : undefined;
  const taskName = typeof input.task_name === "string" ? input.task_name : undefined;
  const target = typeof input.target === "string" && input.target !== output.taskId ? input.target : "";
  if (name === "spawn_agent" && !failed && conversationId && typeof output.taskId === "string") {
    return (
      <ChatDelegatedTask
        fileHost={fileHost}
        conversationId={conversationId}
        taskId={output.taskId}
        parentSessionId={delegatedParentSessionId}
        name={typeof output.name === "string" ? output.name : taskName || "子任务"}
        message={message}
      />
    );
  }
  const denied = part.state === "output-denied";
  const showTarget = target && target !== "parent" && name !== "followup_task";
  const hasDetails = Boolean(showTarget || message || Array.isArray(output.tasks) || failed);
  const status = denied ? "cancelled" : failed ? "failed" : completed ? "completed" : "running";
  const label = denied
    ? "已拒绝"
    : failed
      ? "失败"
      : completed
        ? actionResult(name, output.status)
        : name === "spawn_agent"
          ? "启动中"
          : "进行中";
  return (
    <Subagent {...disclosure}>
      <SubagentHeader
        {...taskAction(name, target, taskName)}
        status={status}
        statusLabel={label}
        collapsible={hasDetails}
      />
      {hasDetails && (
        <SubagentContent className="wrap-anywhere">
          {showTarget && <p className="text-xs">目标 · {target}</p>}
          {message && <p className="whitespace-pre-wrap">{message}</p>}
          {Array.isArray(output.tasks) && <TaskSnapshot tasks={output.tasks} />}
          {part.state === "output-error" && <p role="alert">{errorText || part.errorText}</p>}
          {outcome?.ok === false && <p role="alert">{outcome.error.message}</p>}
          {denied && <p>{part.approval.reason || "已拒绝此操作。"}</p>}
        </SubagentContent>
      )}
    </Subagent>
  );
}
