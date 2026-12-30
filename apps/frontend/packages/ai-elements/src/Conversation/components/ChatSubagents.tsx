import { Tool, ToolContent, ToolHeader } from "@repo/ai-elements";
import type { UIMessage } from "ai/ui";
import { UsersIcon } from "lucide-react";
import { useId } from "react";

import { subagentPresentation, toolRecord } from "../lib/tool-presentation";
import { ChatDelegatedTask } from "./ChatDelegatedTask";
import type { MessageFileHost } from "./ChatFileLink";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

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
          const task = toolRecord(value);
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
  nested,
  conversationId,
  delegatedParentSessionId,
  fileHost,
  errorText,
}: {
  part: ToolPart;
  nested?: boolean;
  conversationId?: string;
  delegatedParentSessionId?: string;
  fileHost?: MessageFileHost;
  errorText?: string;
}) {
  const { name, output, outcome, completed, failed, message, taskName, target, title } = subagentPresentation(part);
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
    <Tool nested={nested}>
      <ToolHeader
        icon={UsersIcon}
        nested={nested}
        type={part.type}
        toolName={name}
        title={title}
        aria-label={title + " · " + label}
        state={denied ? "output-denied" : failed ? "output-error" : completed ? "output-available" : "input-available"}
        statusLabel={label}
        disabled={!hasDetails}
      />
      {hasDetails && (
        <ToolContent className="wrap-anywhere">
          {showTarget && <p className="text-xs">目标 · {target}</p>}
          {message && <p className="whitespace-pre-wrap">{message}</p>}
          {Array.isArray(output.tasks) && <TaskSnapshot tasks={output.tasks} />}
          {part.state === "output-error" && <p role="alert">{errorText || part.errorText}</p>}
          {outcome?.ok === false && <p role="alert">{outcome.error.message}</p>}
          {denied && <p>{part.approval.reason || "已拒绝此操作。"}</p>}
        </ToolContent>
      )}
    </Tool>
  );
}
