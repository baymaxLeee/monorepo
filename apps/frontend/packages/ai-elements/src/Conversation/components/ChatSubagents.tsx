import { Subagent, SubagentContent, SubagentHeader, Task, TaskTitle } from "@repo/ai-elements";
import { Button } from "@repo/design-system";
import { getToolName, type UIMessage } from "ai";

import { useChildStream } from "./AgentTreeView";
import { ChatMessageView } from "./ChatMessageView";
import { useToolDisclosure } from "./useToolDisclosure";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

const turnOutcomeLabels = { completed: "已完成", failed: "失败", cancelled: "已取消" };

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function ConnectedChildStream({
  conversationId,
  taskId,
  parentSessionId,
  name,
  message,
}: {
  conversationId: string;
  taskId: string;
  parentSessionId?: string;
  name: string;
  message?: string;
}) {
  const snapshot = useChildStream(taskId, parentSessionId);
  const frame = snapshot?.frame;
  const error = snapshot?.error;
  const outcome = frame?.status === "idle" ? frame.latestTurnOutcome : undefined;
  const status = error ? "failed" : frame?.status === "working" ? "running" : outcome;
  const disclosure = useToolDisclosure(Boolean(error || (frame && frame.status !== "working")));
  const label = error
    ? "失败"
    : frame?.status === "working"
      ? "运行中"
      : frame?.status === "idle"
        ? outcome
          ? turnOutcomeLabels[outcome]
          : "空闲"
        : frame?.status === "ended"
          ? "已结束"
          : "已派发";
  const messages = frame?.messages ?? [];
  return (
    <Subagent {...disclosure}>
      <SubagentHeader name={`${name} · ${label}`} status={status} />
      <SubagentContent>
        {message && !frame && <p className="text-xs text-muted-foreground">{message}</p>}
        {messages.map((childMessage) => (
          <ChatMessageView
            key={childMessage.id}
            message={childMessage}
            showHeader={false}
            showFooter={false}
            conversationId={conversationId}
            delegatedParentSessionId={frame?.childSessionId}
            streaming={childMessage.metadata?.status === "streaming"}
            busy={false}
          />
        ))}
        {error && (
          <div>
            <p role="alert">{error}</p>
            <Button type="button" size="sm" variant="outline" onClick={snapshot?.retry}>
              重新连接
            </Button>
          </div>
        )}
      </SubagentContent>
    </Subagent>
  );
}

export function ChatSubagents({
  part,
  conversationId,
  delegatedParentSessionId,
}: {
  part: ToolPart;
  conversationId?: string;
  delegatedParentSessionId?: string;
}) {
  const name = getToolName(part);
  const input = record(part.input);
  const output = record(part.state === "output-available" ? part.output : undefined);
  const completed = part.state === "output-available" && !part.preliminary;
  const failed = part.state === "output-error" || part.state === "output-denied";
  const status = failed ? "failed" : completed ? "completed" : "pending";
  const disclosure = useToolDisclosure(completed || failed);
  const message = typeof input.message === "string" ? input.message : undefined;
  if (name === "spawn_agent" && conversationId && typeof output.taskId === "string") {
    return (
      <ConnectedChildStream
        conversationId={conversationId}
        taskId={output.taskId}
        parentSessionId={delegatedParentSessionId}
        name={String(input.task_name ?? name)}
        message={message}
      />
    );
  }
  const label = { failed: "失败", completed: "已完成", pending: "待执行" }[status];
  return (
    <Subagent {...disclosure}>
      <SubagentHeader name={`${name} · ${label}`} status={status} />
      <SubagentContent>
        {message && <p>{message}</p>}
        {typeof input.target === "string" && <p>{input.target}</p>}
        {Array.isArray(output.tasks) &&
          (output.tasks.length ? (
            output.tasks.map((value) => {
              const task = record(value);
              return (
                <Task key={String(task.taskId)} status={task.status === "working" ? "running" : "pending"}>
                  <TaskTitle>
                    {String(task.name)} ·{" "}
                    {task.status === "working" ? "运行中" : task.status === "ended" ? "已结束" : "空闲"}
                  </TaskTitle>
                </Task>
              );
            })
          ) : (
            <p>当前没有子任务</p>
          ))}
        {part.state === "output-error" && <p role="alert">{part.errorText}</p>}
      </SubagentContent>
    </Subagent>
  );
}
