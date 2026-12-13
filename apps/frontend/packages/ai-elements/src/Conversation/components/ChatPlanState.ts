import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { z } from "zod";

import type { ChatUIMessage } from "../lib/chat-message";
import { toolSettled, toolUiKind } from "../lib/conversation-messages";
import { publishedWorkspaceFileSchema } from "../lib/generated/chat-ui";
import { parseToolOutcome } from "../lib/tool-outcome";
import type { DeliverableCompletion, DeliverableKind, TodoItem } from "./ChatTodoListCard";
import { parseTodoListOutput } from "./ChatTodoListCard";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;
type DeliverablePartStatus = DeliverableCompletion[DeliverableKind][number];

export type ActiveTodoList = {
  toolCallId: string;
  todos: TodoItem[];
  deliverableCompletion: DeliverableCompletion;
};

// Each SDK snapshot clones the part wrapper, but a settled output keeps its
// identity. The transcript and composer share these projections until GC.
const plans = new WeakMap<object, ReturnType<typeof parseTodoListOutput>>();
const deliveries = new WeakMap<object, DeliverablePartStatus>();
const publishedBatch = z.object({ files: z.array(publishedWorkspaceFileSchema).min(1) });

function settledPlan(output: unknown) {
  if (!output || typeof output !== "object") return null;
  const cached = plans.get(output);
  if (cached !== undefined) return cached;
  const plan = parseTodoListOutput(output);
  plans.set(output, plan);
  return plan;
}

function emptyDeliverableCompletion(): DeliverableCompletion {
  return { artifact: [], image: [], video: [] };
}

function deliverableKind(part: ToolPart): DeliverableKind | null {
  const toolName = getToolName(part);
  if (toolName === "generate_images") return "image";
  if (toolName === "generate_video") return "video";
  return toolUiKind(part) === "artifact" ? "artifact" : null;
}

function deliverablePartStatus(part: ToolPart): DeliverablePartStatus {
  if (part.state === "output-error") {
    return /取消|cancel/i.test(part.errorText) ? "cancelled" : "error";
  }
  if (part.state !== "output-available" || part.preliminary) return "running";
  const { output } = part;
  if (!output || typeof output !== "object") return "error";
  const cached = deliveries.get(output);
  if (cached) return cached;
  const outcome = parseToolOutcome(output);
  const status =
    outcome?.status === "running"
      ? "running"
      : outcome?.status === "completed" && publishedBatch.safeParse(outcome.data).success
        ? "completed"
        : "error";
  deliveries.set(output, status);
  return status;
}

// The persisted UIMessage tool parts remain authoritative. This projection gives
// the composer one current snapshot without introducing another stream.
export function projectMessageActiveTodoList(message: ChatUIMessage): ActiveTodoList | null | undefined {
  for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex--) {
    const part = message.parts[partIndex];
    if (
      !isToolUIPart(part) ||
      toolUiKind(part) !== "todo-list" ||
      part.state !== "output-available" ||
      part.preliminary
    )
      continue;
    const snapshot = settledPlan(part.output);
    if (!snapshot) continue;
    if (snapshot.todos.length === 0) return null;
    const deliverableCompletion = emptyDeliverableCompletion();
    for (let index = partIndex + 1; index < message.parts.length; index++) {
      const candidate = message.parts[index];
      if (!candidate || !isToolUIPart(candidate)) continue;
      const deliverable = deliverableKind(candidate);
      if (deliverable) deliverableCompletion[deliverable].push(deliverablePartStatus(candidate));
    }
    return {
      toolCallId: part.toolCallId,
      todos: snapshot.todos,
      deliverableCompletion,
    };
  }
  return undefined;
}

export function projectActiveTodoList(messages: ChatUIMessage[]): ActiveTodoList | null {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex];
    const projection = projectMessageActiveTodoList(message);
    if (projection !== undefined) return projection;
    if (message.role === "assistant") return null;
  }
  return null;
}

// The row index and the rendered body share one projection per SDK parts array.
type VisibleParts = (ChatUIMessage["parts"][number] | null)[];
const visiblePartsCache = new WeakMap<ChatUIMessage["parts"], VisibleParts>();

// Plan progress lives in the active composer surface. Approval and failure
// states remain in the transcript because they require user action or diagnosis.
export function visibleMessageParts(parts: ChatUIMessage["parts"]): VisibleParts {
  const cached = visiblePartsCache.get(parts);
  if (cached) return cached;
  const visible = parts.map((part) => {
    // Sources and files are positioned by the message body, outside the tool log.
    if (
      part.type === "source-url" ||
      part.type === "source-document" ||
      part.type === "data-file" ||
      part.type === "step-start"
    )
      return null;
    // ReactChatState pushes its working message before it starts publishing
    // shallow snapshots. Keep memo comparisons independent of live mutations.
    if (!isToolUIPart(part))
      return (part.type === "text" || part.type === "reasoning") && part.state === "streaming" ? { ...part } : part;
    if (
      toolUiKind(part) === "todo-list" &&
      (part.state === "input-streaming" ||
        part.state === "input-available" ||
        (part.state === "output-available" && (part.preliminary || settledPlan(part.output))))
    )
      return null;
    return toolSettled(part) ? part : { ...part };
  });
  visiblePartsCache.set(parts, visible);
  return visible;
}
