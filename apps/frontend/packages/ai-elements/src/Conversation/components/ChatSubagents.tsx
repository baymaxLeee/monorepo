import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
  Subagent,
  SubagentContent,
  SubagentHeader,
  Task,
  TaskDescription,
  TaskTitle,
  ToolJsonBlock,
} from "@repo/ai-elements";
import { MessageResponse } from "@repo/ai-elements/message-response";
import { getConversationDelegatedTaskTrace, type DelegatedTaskTrace } from "@repo/api/chat";
import { useQuery } from "@tanstack/react-query";
import { getToolName, type UIMessage } from "ai";
import { useContext, useEffect, useRef } from "react";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
} from "../hooks/useInteractionResponseController";
import { ConversationHostContext, SessionGeneratingContext } from "../lib/session-host";
import { useToolDisclosure } from "./useToolDisclosure";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function activityStatus(value: string) {
  if (value === "completed") return "completed";
  if (["failed", "interrupted", "cancelled", "rejected", "unknown"].includes(value)) return "failed";
  return "running";
}

function ChildApproval({
  binding,
  respond,
}: {
  binding: InteractionPresentationBinding;
  respond: (binding: InteractionPresentationBinding, optionId: string) => Promise<void>;
}) {
  const options = binding.approvalOptions;
  if (binding.status !== "open" || !options) return null;
  const sessionOptionId = options.sessionOptionId;
  return (
    <Confirmation approval={{ id: binding.interactionId }} state="approval-requested">
      <ConfirmationRequest>
        <ConfirmationTitle>此子 Agent 的工具需要你的授权。</ConfirmationTitle>
        <ConfirmationActions>
          <ConfirmationAction variant="outline" onClick={() => void respond(binding, options.declineOptionId)}>
            拒绝
          </ConfirmationAction>
          <ConfirmationAction onClick={() => void respond(binding, options.acceptOptionId)}>允许</ConfirmationAction>
          {sessionOptionId && (
            <ConfirmationAction variant="outline" onClick={() => void respond(binding, sessionOptionId)}>
              允许本会话
            </ConfirmationAction>
          )}
        </ConfirmationActions>
      </ConfirmationRequest>
    </Confirmation>
  );
}

export function ChildTaskTrace({
  trace,
  name,
  message,
  error,
  respondToApproval,
}: {
  trace?: DelegatedTaskTrace;
  name: string;
  message?: string;
  error?: string;
  respondToApproval?: (binding: InteractionPresentationBinding, optionId: string) => Promise<void>;
}) {
  const status = trace ? activityStatus(trace.status) : "pending";
  const label =
    trace?.status === "cancelled"
      ? "已中断"
      : { pending: "已派发", running: "运行中", completed: "已完成", failed: "失败" }[status];
  const disclosure = useToolDisclosure(status === "completed" || status === "failed");
  return (
    <Subagent {...disclosure}>
      <SubagentHeader
        name={`${name} · ${label}${trace?.steps ? ` · ${trace.steps} 步` : ""}`}
        model={trace?.model}
        status={status}
      />
      <SubagentContent>
        {message && <p className="text-xs text-muted-foreground">{message}</p>}
        {trace?.tools.map((call) => (
          <Task key={call.id} status={activityStatus(call.status)}>
            <TaskTitle>{`${call.agent} · ${call.label || call.name}`}</TaskTitle>
            <TaskDescription>{call.error || call.status}</TaskDescription>
            {(call.input !== null || call.output !== null) && (
              <details className="mt-1 text-xs">
                <summary className="cursor-pointer text-muted-foreground">查看调用内容</summary>
                {call.input !== null && <ToolJsonBlock className="mt-2" value={call.input} />}
                {call.output !== null && <ToolJsonBlock className="mt-2" value={call.output} />}
              </details>
            )}
            {call.interaction && respondToApproval && (
              <ChildApproval binding={call.interaction} respond={respondToApproval} />
            )}
          </Task>
        ))}
        {(error || trace?.error) && <p role="alert">{error || trace?.error}</p>}
        {trace?.report && <MessageResponse>{trace.report}</MessageResponse>}
      </SubagentContent>
    </Subagent>
  );
}

function ConnectedChildTrace({
  conversationId,
  taskId,
  name,
  message,
  interactionController,
}: {
  conversationId: string;
  taskId: string;
  name: string;
  message?: string;
  interactionController?: InteractionResponseController;
}) {
  const host = useContext(ConversationHostContext);
  const generating = useContext(SessionGeneratingContext);
  const wasGenerating = useRef(generating);
  if (!host) throw new Error("缺少会话来源");
  const query = useQuery({
    queryKey: ["chat", host.kind, "delegated-task", conversationId, taskId],
    queryFn: ({ signal }) =>
      host.kind === "local"
        ? host.bridge.getDelegatedTaskTrace(conversationId, taskId)
        : getConversationDelegatedTaskTrace(conversationId, taskId, { signal, skipErrorNotify: true }),
    refetchInterval: (q) => (!generating && q.state.data && q.state.data.status !== "running" ? false : 2000),
  });
  const { refetch } = query;
  const respondToApproval = async (binding: InteractionPresentationBinding, optionId: string) => {
    if (await interactionController?.submitTreeApproval(binding, { optionId })) await refetch();
  };
  useEffect(() => {
    if (wasGenerating.current && !generating) void refetch();
    wasGenerating.current = generating;
  }, [generating, refetch]);
  return (
    <ChildTaskTrace
      trace={query.data}
      name={name}
      message={message}
      error={query.isError ? "子任务进度暂时无法读取" : undefined}
      respondToApproval={interactionController ? respondToApproval : undefined}
    />
  );
}

export function ChatSubagents({
  part,
  conversationId,
  interactionController,
}: {
  part: ToolPart;
  conversationId?: string;
  interactionController?: InteractionResponseController;
}) {
  const name = getToolName(part);
  const input = record(part.input);
  const output = record(part.state === "output-available" ? part.output : undefined);
  const completed = part.state === "output-available" && !part.preliminary;
  const failed = part.state === "output-error" || part.state === "output-denied";
  const disclosure = useToolDisclosure(completed || failed);
  const status = failed ? "failed" : completed ? "completed" : "pending";
  const message = typeof input.message === "string" ? input.message : undefined;
  if (name === "spawn_agent" && conversationId && typeof output.taskId === "string") {
    return (
      <ConnectedChildTrace
        conversationId={conversationId}
        taskId={output.taskId}
        name={String(input.task_name ?? name)}
        message={message}
        interactionController={interactionController}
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
