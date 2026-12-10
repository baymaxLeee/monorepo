import { Subagent, SubagentContent, SubagentHeader, Task, TaskTitle } from "@repo/ai-elements";
import { getToolName, type UIMessage } from "ai";
import { useContext, useEffect, useMemo, useState } from "react";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
} from "../hooks/useInteractionResponseController";
import { useInteractionResponseController } from "../hooks/useInteractionResponseController";
import { followDelegatedTaskStream, type DelegatedTaskStreamFrame } from "../lib/delegated-task-stream";
import { ConversationHostContext } from "../lib/session-host";
import { ChatMessageView } from "./ChatMessageView";
import { useToolDisclosure } from "./useToolDisclosure";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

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
  const host = useContext(ConversationHostContext);
  if (!host) throw new Error("缺少会话来源");
  const localBridge = host.kind === "local" ? host.bridge : undefined;
  const streamHost = useMemo(
    () => (localBridge ? { kind: "local" as const, bridge: localBridge } : { kind: "cloud" as const }),
    [localBridge],
  );
  const [frame, setFrame] = useState<DelegatedTaskStreamFrame | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    setFrame(null);
    setError(null);
    void followDelegatedTaskStream(streamHost, conversationId, taskId, parentSessionId, setFrame, stop.signal).catch(
      (cause: unknown) => {
        if (!stop.signal.aborted) setError(cause instanceof Error ? cause.message : "子任务消息流读取失败");
      },
    );
    return () => stop.abort();
  }, [conversationId, parentSessionId, streamHost, taskId]);
  const interactionController = useInteractionResponseController({
    conversationId: frame?.childSessionId ?? `${conversationId}:${taskId}`,
    bindings: frame?.interactionBindings ?? [],
    submitInteractionResponse: host.submitInteractionResponse,
  });
  const status = error ? "failed" : frame?.status === "working" || !frame ? "pending" : "completed";
  const disclosure = useToolDisclosure(status !== "pending");
  const label = error
    ? "失败"
    : frame?.status === "working"
      ? "运行中"
      : frame?.status === "idle"
        ? "空闲"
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
            interactionController={interactionController}
            busy={false}
          />
        ))}
        {error && <p role="alert">{error}</p>}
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
  interactionController?: InteractionResponseController;
  interactionBindings?: readonly InteractionPresentationBinding[];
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
                <Task key={String(task.taskId)} status={task.status === "ended" ? "completed" : "running"}>
                  <TaskTitle>{String(task.name)}</TaskTitle>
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
