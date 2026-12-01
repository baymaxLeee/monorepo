import { getToolName, isToolUIPart, type UIMessage } from "ai";

import { parseArtifactOutputs } from "../lib/artifact-output";
import type { ChatUIMessage } from "../lib/chat-message";
import { toolUiKind } from "../lib/conversation-messages";
import { parseToolOutcome } from "../lib/tool-outcome";
import type { DeliverableCompletion, DeliverableKind, TodoItem } from "./ChatTodoListCard";
import { parseTodoListOutput } from "./ChatTodoListCard";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;
type DeliverablePartStatus = DeliverableCompletion[DeliverableKind][number];

export type ActiveTodoList = {
  revision: string;
  todos: TodoItem[];
  deliverableCompletion: DeliverableCompletion;
};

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
    return "errorText" in part && /取消|cancel/i.test(part.errorText) ? "cancelled" : "error";
  }
  const output = "output" in part ? part.output : undefined;
  const outcome = parseToolOutcome(output);
  if (outcome?.ok === false) return "error";
  if (parseArtifactOutputs(output).length > 0) return "completed";
  return "running";
}

// The persisted UIMessage tool parts remain authoritative. This projection gives
// the composer one current snapshot without introducing another stream.
export function projectMessageActiveTodoList(message: ChatUIMessage): ActiveTodoList | null | undefined {
  for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex--) {
    const part = message.parts[partIndex];
    if (!isToolUIPart(part) || toolUiKind(part) !== "todo-list" || part.state !== "output-available") continue;
    const snapshot = parseTodoListOutput(part.output);
    if (!snapshot) continue;
    if (snapshot.todos.length === 0) return null;
    const deliverableCompletion = emptyDeliverableCompletion();
    for (const candidate of message.parts.slice(partIndex + 1)) {
      if (!isToolUIPart(candidate)) continue;
      const deliverable = deliverableKind(candidate);
      if (deliverable) deliverableCompletion[deliverable].push(deliverablePartStatus(candidate));
    }
    return {
      revision: JSON.stringify([part.toolCallId, snapshot.todos, deliverableCompletion]),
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

// Plan progress lives in the active composer surface. Approval and failure
// states remain in the transcript because they require user action or diagnosis.
export function visibleMessageParts(parts: ChatUIMessage["parts"]): (ChatUIMessage["parts"][number] | null)[] {
  return parts.map((part) => {
    if (part.type === "source-url" || part.type === "source-document" || part.type === "step-start") return null;
    if (!isToolUIPart(part) || toolUiKind(part) !== "todo-list") return part;
    if (
      part.state === "approval-requested" ||
      part.state === "approval-responded" ||
      part.state === "output-denied" ||
      part.state === "output-error"
    ) {
      return part;
    }
    if (part.state === "output-available" && !parseTodoListOutput(part.output)) return part;
    return null;
  });
}
