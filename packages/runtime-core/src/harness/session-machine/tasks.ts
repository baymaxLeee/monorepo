import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import type { ClearedBy } from "#protocol/session-events/families/call.js";
import type { ImportedDataPart } from "#protocol/session-events/families/delivery.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { queuedMessageOutput, renderAgentTaskResult } from "../../agent/prompt.js";
import { callSettled, callStarted, toJsonValue } from "../call-facts.js";
import { fact, transition, type Transition } from "./commit.js";

export interface StartTaskInput {
  readonly callId: string;
  readonly taskId: string;
  readonly kind: "agent" | "tool";
  readonly name: string;
  readonly clearedBy?: ClearedBy;
  readonly child?: {
    readonly sessionId: string;
    readonly name: string;
    readonly deliveryId: string;
  };
}

export type TaskResult =
  | { readonly outcome: "completed"; readonly output?: unknown; readonly publications?: readonly ImportedDataPart[] }
  | { readonly outcome: "failed"; readonly error: ErrorInfo }
  | { readonly outcome: "cancelled"; readonly reason?: string };

function admissionReceipt(
  callId: string,
  output: unknown,
  modelOutput: Parameters<typeof callSettled>[0]["modelOutput"] = { type: "json", value: toJsonValue(output) },
) {
  return callSettled({
    callId,
    outcome: "completed",
    output,
    modelOutput,
  });
}

export function parentMessageReceipt(callId: string, taskId: string) {
  return transition([admissionReceipt(callId, { taskId, status: "queued" }, queuedMessageOutput(taskId))]);
}

export function startTask(view: SessionView, input: StartTaskInput): Transition {
  const call = view.calls[input.callId];
  if (call?.status !== "requested") throw new Error("Only a requested Call may start a Task");
  if (view.tasks[input.taskId] !== undefined) throw new Error(`Task ${input.taskId} already exists`);
  if (input.child !== undefined && view.childSessions[input.child.sessionId] !== undefined) {
    throw new Error(`Child Session ${input.child.sessionId} already exists`);
  }
  return transition([
    fact("task.started", {
      kind: input.kind,
      name: input.name,
      startedBy: { callId: input.callId },
      taskId: input.taskId,
    }),
    callStarted(input.callId, { clearedBy: input.clearedBy, taskId: input.taskId }),
    ...(input.child === undefined
      ? []
      : [
          fact("child.opened", {
            name: input.child.name,
            owner: { taskId: input.taskId },
            sessionId: input.child.sessionId,
          }),
          fact("child.sent", {
            callId: input.callId,
            childDeliveryId: input.child.deliveryId,
            sessionId: input.child.sessionId,
          }),
        ]),
    admissionReceipt(input.callId, {
      taskId: input.taskId,
      name: input.name,
      childSessionId: input.child?.sessionId,
    }),
  ]);
}

/** Attach a later send/follow-up Call to a still-addressable Task. */
export function startTaskCall(
  view: SessionView,
  input: {
    readonly callId: string;
    readonly taskId: string;
    readonly childDelivery: { readonly sessionId: string; readonly deliveryId: string };
    readonly receipt: { readonly taskId: string; readonly status: string };
  },
): Transition {
  const call = view.calls[input.callId];
  if (call?.status !== "requested") throw new Error(`Call ${input.callId} is not active`);
  const task = view.tasks[input.taskId];
  if (!task || task.status === "ended") throw new Error(`Task ${input.taskId} is not addressable`);
  return transition([
    ...(task.status === "idle" ? [fact("task.resumed", { taskId: task.taskId })] : []),
    callStarted(call.callId, { taskId: input.taskId }),
    fact("child.sent", {
      callId: call.callId,
      childDeliveryId: input.childDelivery.deliveryId,
      sessionId: input.childDelivery.sessionId,
    }),
    admissionReceipt(
      call.callId,
      input.receipt,
      input.receipt.status === "queued" ? queuedMessageOutput(input.taskId) : undefined,
    ),
  ]);
}

export function completeTaskAssignment(
  view: SessionView,
  input: { taskId: string; deliveryId: string; result: TaskResult },
): Transition {
  const task = view.tasks[input.taskId];
  if (!task || task.status !== "running") throw new Error(`Task ${input.taskId} is not running`);
  const { result } = input;
  const completedAgent = task.kind === "agent" && result.outcome === "completed";
  const publications = completedAgent ? result.publications : undefined;
  const child = Object.values(view.childSessions).find(
    (row) => "taskId" in row.owner && row.owner.taskId === task.taskId,
  );
  const callId = child?.deliveries?.at(-1)?.callId ?? task.startedBy.callId;
  return transition([
    completedAgent
      ? fact("task.idled", { taskId: task.taskId, outcome: "completed" })
      : fact("task.ended", {
          taskId: task.taskId,
          outcome: result.outcome,
          ...(result.outcome === "failed" ? { error: result.error } : {}),
          ...(result.outcome === "cancelled" ? { reason: result.reason } : {}),
        }),
    // Successful workers report prose through send_message themselves.
    // Completion is activity, never a second copy of the child's final text.
    ...(completedAgent && !publications?.length
      ? []
      : [
          fact("delivery.admitted", {
            deliveryId: input.deliveryId,
            source: {
              taskId: task.taskId,
              callId,
              ...(publications?.length && { publications }),
            },
            parts: completedAgent ? [] : [{ kind: "text", text: renderAgentTaskResult(task, result) }],
          }),
        ]),
  ]);
}
