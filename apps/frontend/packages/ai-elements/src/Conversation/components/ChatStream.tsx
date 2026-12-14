import { type Chat, useChat } from "@ai-sdk/react";
import { replaceEqualDeep } from "@tanstack/react-query";
import { getToolName, isToolUIPart } from "ai";
import { type ComponentProps, type Ref, memo, useDeferredValue, useEffect, useMemo, useRef } from "react";

import type { ChatUIMessage } from "../lib/chat-message";
import { toolUiKind } from "../lib/conversation-messages";
import { SessionGeneratingContext } from "../lib/session-host";
import { AgentTreeObserver } from "./AgentTreeView";
import { createSnapshotTailProjection } from "./chat-render-cache";
import { projectMessageActiveTodoList, type ActiveTodoList } from "./ChatPlanState";
import { ChatTranscript, type ChatTranscriptHandle } from "./ChatTranscript";
import type { PendingAgentInput } from "./PendingInputStack";

type ChatStreamProps = Omit<ComponentProps<typeof ChatTranscript>, "messages" | "status"> & {
  chat: Chat<ChatUIMessage>;
  resume?: boolean;
  scrollRef?: Ref<ChatTranscriptHandle>;
  onStatusChange: (status: Chat<ChatUIMessage>["status"]) => void;
  onCanvasChange?: () => void;
  onPageToolWaiting?: (waiting: boolean) => void;
  onPageToolCalls?: (calls: readonly PageToolCall[]) => void;
  onActivePlanChange?: (plan: ActiveTodoList | null) => void;
  onPendingInputsDelivered?: (ids: ReadonlySet<string>) => void;
};

export type PageToolCall = {
  assistantMessageId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
};

type ChatStreamContentProps = ChatStreamProps & { inputReceipts?: readonly PendingAgentInput[] };

const canvasCompletionCountByMessage = new WeakMap<ChatUIMessage, number>();
const steeringIdsByMessage = new WeakMap<ChatUIMessage, readonly string[]>();

function steeringIds(message: ChatUIMessage) {
  let ids = steeringIdsByMessage.get(message);
  if (!ids) {
    ids = message.parts.flatMap((part) => (part.type === "steering-message" ? [part.id] : []));
    steeringIdsByMessage.set(message, ids);
  }
  return ids;
}

function addSteeringIds(previous: ReadonlySet<string>, message: ChatUIMessage): ReadonlySet<string> {
  const ids = steeringIds(message);
  if (ids.every((id) => previous.has(id))) return previous;
  const next = new Set(previous);
  ids.forEach((id) => next.add(id));
  return next;
}

function sameIds(previous: ReadonlySet<string>, next: ReadonlySet<string>) {
  return previous.size === next.size && [...previous].every((id) => next.has(id));
}

function countMessageCanvasCompletions(message: ChatUIMessage) {
  let count = canvasCompletionCountByMessage.get(message);
  if (count === undefined) {
    count = message.parts.filter(
      (part) =>
        (part.type === "tool-create_canvas_storyboard_drafts" ||
          part.type === "tool-generate_canvas_nodes" ||
          part.type === "tool-update_canvas_node") &&
        "state" in part &&
        part.state === "output-available" &&
        !part.preliminary,
    ).length;
    canvasCompletionCountByMessage.set(message, count);
  }
  return count;
}

function extendActivePlan(previous: ActiveTodoList | null, message: ChatUIMessage) {
  const messagePlan = projectMessageActiveTodoList(message);
  if (messagePlan !== undefined) return messagePlan;
  return message.role === "assistant" ? null : previous;
}

function hasStreamingToolInput(messages: ChatUIMessage[]) {
  const last = messages.at(-1);
  return (
    last?.role === "assistant" && last.parts.some((part) => isToolUIPart(part) && part.state === "input-streaming")
  );
}

function appendPageToolCalls(previous: readonly PageToolCall[], message: ChatUIMessage): readonly PageToolCall[] {
  if (message.role !== "assistant") return previous;
  const calls = message.parts.flatMap((part) =>
    isToolUIPart(part) && part.state === "input-available" && !part.providerExecuted && toolUiKind(part) === "agent-ui"
      ? [
          {
            assistantMessageId: message.id,
            toolCallId: part.toolCallId,
            toolName: getToolName(part),
            input: part.input,
          },
        ]
      : [],
  );
  return calls.length ? [...previous, ...calls] : previous;
}

// The only live SDK subscriber in the conversation UI. Keeping it below the
// scroller shell means text deltas cannot re-render its provider or viewport.
export const ChatStreamContent = memo(function ChatStreamContent({
  chat,
  resume = false,
  onStatusChange,
  onCanvasChange,
  onPageToolWaiting,
  onPageToolCalls,
  onActivePlanChange,
  onPendingInputsDelivered,
  scrollRef,
  inputReceipts,
  ...props
}: ChatStreamContentProps) {
  const { messages, status } = useChat({ chat, resume, throttle: 50 });
  const liveTranscript = useMemo(() => ({ messages, status }), [messages, status]);
  const deferredTranscript = useDeferredValue(liveTranscript);
  // Tool arguments are already bounded by the SDK throttle and must remain
  // observable while they stream. Deferring them can restart the background
  // render on every delta, leaving the visible tool card stale until input ends.
  const transcript = hasStreamingToolInput(messages) ? liveTranscript : deferredTranscript;
  const projectActivePlan = useMemo(
    () =>
      createSnapshotTailProjection<ChatUIMessage, ActiveTodoList | null>(
        null,
        extendActivePlan,
        (previous, next) => replaceEqualDeep(previous, next) === previous,
      ),
    [],
  );
  const activePlan = projectActivePlan(transcript.messages);
  const projectCanvasCompletions = useMemo(
    () =>
      createSnapshotTailProjection<ChatUIMessage, number>(
        0,
        (count, message) => count + countMessageCanvasCompletions(message),
      ),
    [],
  );
  const canvasCompletions = projectCanvasCompletions(messages);
  const projectDeliveredSteeringIds = useMemo(
    () => createSnapshotTailProjection<ChatUIMessage, ReadonlySet<string>>(new Set(), addSteeringIds, sameIds),
    [],
  );
  const deliveredSteeringIds = projectDeliveredSteeringIds(messages);
  const projectPageToolCalls = useMemo(
    () =>
      createSnapshotTailProjection<ChatUIMessage, readonly PageToolCall[]>([], appendPageToolCalls, (previous, next) =>
        Object.is(replaceEqualDeep(previous, next), previous),
      ),
    [],
  );
  const pageToolCalls = projectPageToolCalls(messages);
  const last = messages.at(-1);
  const waiting =
    !!onPageToolWaiting &&
    last?.role === "assistant" &&
    last.parts.some(
      (part) =>
        isToolUIPart(part) &&
        part.state === "input-available" &&
        !part.providerExecuted &&
        toolUiKind(part) === "agent-ui",
    );
  useEffect(() => {
    onPageToolWaiting?.(waiting);
  }, [onPageToolWaiting, waiting]);
  useEffect(() => {
    onPageToolCalls?.(pageToolCalls);
  }, [onPageToolCalls, pageToolCalls]);
  const canvasCallback = useRef(onCanvasChange);
  const pendingInputsDeliveredCallback = useRef(onPendingInputsDelivered);
  useEffect(() => {
    canvasCallback.current = onCanvasChange;
  }, [onCanvasChange]);
  useEffect(() => {
    pendingInputsDeliveredCallback.current = onPendingInputsDelivered;
  }, [onPendingInputsDelivered]);
  useEffect(() => {
    if (canvasCompletions) canvasCallback.current?.();
  }, [canvasCompletions]);
  useEffect(() => {
    onStatusChange(status);
  }, [status, onStatusChange]);
  useEffect(() => {
    onActivePlanChange?.(activePlan);
  }, [activePlan, onActivePlanChange]);
  useEffect(() => {
    pendingInputsDeliveredCallback.current?.(deliveredSteeringIds);
  }, [deliveredSteeringIds]);
  const receipts = inputReceipts?.length ? (
    <details className="text-sm text-muted-foreground">
      <summary className="cursor-pointer">补充消息投递记录（{inputReceipts.length}）</summary>
      <ul className="mt-2 space-y-2">
        {inputReceipts.map((input) => (
          <li key={input.id}>
            <span className="whitespace-pre-wrap break-words">{input.text}</span>
            <span className="ml-2">未加入当前任务</span>
          </li>
        ))}
      </ul>
    </details>
  ) : null;
  return (
    <SessionGeneratingContext.Provider value={status === "streaming" || status === "submitted"}>
      <AgentTreeObserver messages={messages} />
      <ChatTranscript
        {...props}
        messages={transcript.messages}
        status={transcript.status}
        scrollRef={scrollRef}
        footer={receipts}
      />
    </SessionGeneratingContext.Provider>
  );
});

export const ChatStream = memo(function ChatStream({
  scrollRef,
  inputReceipts,
  ...content
}: ChatStreamProps & { inputReceipts?: readonly PendingAgentInput[] }) {
  return <ChatStreamContent {...content} scrollRef={scrollRef} inputReceipts={inputReceipts} />;
});
