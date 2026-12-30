import type { WorkflowStatus } from "@repo/ai-elements";
import { getToolName, isToolUIPart, type UIMessage } from "ai/ui";
import { z } from "zod";

import type { ChatUIMessage } from "../lib/chat-message";
import { toolSettled, toolUiKind } from "../lib/conversation-messages";
import { nestedToolMetadataSchema, planSnapshotSchema, publishedWorkspaceFileSchema } from "../lib/generated/chat-ui";
import { parseToolOutcome } from "../lib/tool-outcome";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;
type Plan = z.infer<typeof planSnapshotSchema>["plan"];
type Deliverable = NonNullable<Plan[number]["deliverable"]>;
export type ActiveTodoList = {
  toolCallId: string;
  todos: { id: string; content: string; status: WorkflowStatus }[];
};

// SDK snapshots can clone the wrapper while keeping the same settled output.
// Cache the immutable inputs only. Later calls and Turn status remain live.
const plans = new WeakMap<object, Plan | null>();
const deliveries = new WeakMap<object, WorkflowStatus>();
const publishedBatch = z.object({ files: z.array(publishedWorkspaceFileSchema).min(1) });

function settledPlan(output: unknown) {
  if (!output || typeof output !== "object") return null;
  const cached = plans.get(output);
  if (cached !== undefined) return cached;
  const outcome = parseToolOutcome(output);
  const parsed = outcome?.status === "completed" && planSnapshotSchema.safeParse(outcome.data);
  const plan = parsed && parsed.success ? parsed.data.plan : null;
  plans.set(output, plan);
  return plan;
}

function deliverableKind(part: ToolPart): Deliverable | null {
  if (toolUiKind(part) !== "artifact") return null;
  const toolName = getToolName(part);
  if (toolName === "generate_images") return "image";
  if (toolName === "generate_video") return "video";
  return toolName === "upload_artifacts" ? "artifact" : null;
}

function deliverablePartStatus(part: ToolPart): WorkflowStatus {
  if (part.state === "output-denied") return "cancelled";
  if (part.state === "output-error") return /取消|cancel/i.test(part.errorText) ? "cancelled" : "failed";
  if (part.state !== "output-available" || part.preliminary) return "running";
  const { output } = part;
  if (!output || typeof output !== "object") return "failed";
  const cached = deliveries.get(output);
  if (cached) return cached;
  const outcome = parseToolOutcome(output);
  const status =
    outcome?.status === "running"
      ? "running"
      : outcome?.status === "completed" && publishedBatch.safeParse(outcome.data).success
        ? "completed"
        : "failed";
  deliveries.set(output, status);
  return status;
}

// One subsequent tool call owns one unfinished step of the same kind, even
// when the batch contains several files. A plan refresh starts a new window.
function projectSteps(message: ChatUIMessage, start: number, plan: Plan): ActiveTodoList["todos"] {
  const batches: Record<Deliverable, WorkflowStatus[]> = { artifact: [], image: [], video: [] };
  for (let index = start; index < message.parts.length; index++) {
    const part = message.parts[index];
    if (!part || !isToolUIPart(part)) continue;
    const kind = deliverableKind(part);
    if (kind) batches[kind].push(deliverablePartStatus(part));
  }
  const cursor: Record<Deliverable, number> = { artifact: 0, image: 0, video: 0 };
  return plan.map(({ step, status, deliverable }, index) => {
    let effective: WorkflowStatus = status === "in_progress" ? "running" : status;
    if (deliverable && status !== "completed" && status !== "cancelled") {
      effective = batches[deliverable][cursor[deliverable]++] ?? effective;
    }
    if (message.metadata?.status === "cancelled" && (effective === "pending" || effective === "running")) {
      effective = "cancelled";
    }
    return { id: String(index), content: step, status: effective };
  });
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
    if (!snapshot.length) return null;
    return { toolCallId: part.toolCallId, todos: projectSteps(message, partIndex + 1, snapshot) };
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
export function visibleMessageParts(parts: ChatUIMessage["parts"]) {
  const workflows = new Set<string>();
  return parts.map((part) => {
    // Reasoning is a transient activity, never transcript content. Sources
    // and files are positioned by the message body, outside the tool log.
    if (
      part.type === "reasoning" ||
      part.type === "source-url" ||
      part.type === "source-document" ||
      part.type === "data-file" ||
      part.type === "step-start"
    )
      return null;
    // ReactChatState pushes its working message before it starts publishing
    // shallow snapshots. Keep memo comparisons independent of live mutations.
    if (!isToolUIPart(part)) return part.type === "text" && part.state === "streaming" ? { ...part } : part;
    if (getToolName(part) === "workflow") workflows.add(part.toolCallId);
    const agent = part.toolMetadata?.agent;
    if (agent && typeof agent === "object" && "parentCallId" in agent) {
      const owner = nestedToolMetadataSchema.safeParse(agent).data;
      if (owner && workflows.has(owner.parentCallId)) return null;
    }
    if (
      toolUiKind(part) === "todo-list" &&
      (part.state === "input-streaming" ||
        part.state === "input-available" ||
        (part.state === "output-available" && (part.preliminary || settledPlan(part.output))))
    )
      return null;
    return toolSettled(part) ? part : { ...part };
  });
}
