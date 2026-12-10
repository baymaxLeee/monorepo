import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import type { ClearedBy } from "#protocol/session-events/families/call.js";
import { callTask } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { renderAgentTaskResult } from "../agents/agent-prompt.js";
import { callSettled, callStarted, toJsonValue } from "./call-facts.js";
import { fact, transition, type Transition } from "./commit.js";

export interface StartTaskInput {
  readonly callId: string;
  readonly taskId: string;
  readonly kind: "agent" | "tool" | (string & {});
  readonly name: string;
  readonly clearedBy?: ClearedBy;
  readonly child?: {
    readonly sessionId: string;
    readonly name: string;
    readonly deliveryId: string;
  };
}

export type TaskResult =
  | { readonly outcome: "completed"; readonly output?: unknown }
  | { readonly outcome: "failed"; readonly error: ErrorInfo }
  | { readonly outcome: "cancelled"; readonly reason?: string };

function admissionReceipt(view: SessionView, callId: string, output: unknown) {
  const admissionEffects = Object.values(view.effects).filter(
    (effect) => effect.callId === callId && effect.status === "claimed",
  );
  const admissionAttempts = Object.values(view.attempts).filter(
    (attempt) => attempt.callId === callId && attempt.status === "running",
  );
  return [
    ...admissionEffects.map((effect) =>
      fact("effect.settled", {
        effectId: effect.effectId,
        outcome: "completed",
      }),
    ),
    ...admissionAttempts.map((attempt) =>
      fact("attempt.settled", {
        attemptId: attempt.attemptId,
        outcome: "completed",
      }),
    ),
    callSettled({ callId, outcome: "completed", output, modelOutput: { type: "json", value: toJsonValue(output) } }),
  ];
}

export function startTask(view: SessionView, input: StartTaskInput): Transition {
  const call = view.calls[input.callId];
  if (call === undefined || call.status === "settled") {
    throw new Error(`Call ${input.callId} is not waiting to start`);
  }
  if (call.status === "running" && callTask(view, call) !== undefined) {
    throw new Error(`Call ${input.callId} already serves Task ${callTask(view, call)}`);
  }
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
    ...(call.status === "requested"
      ? [
          callStarted(input.callId, {
            ...(input.clearedBy === undefined ? {} : { clearedBy: input.clearedBy }),
            taskId: input.taskId,
          }),
        ]
      : []),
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
    ...admissionReceipt(view, input.callId, {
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
  if (!call || call.status === "settled") throw new Error(`Call ${input.callId} is not active`);
  const task = view.tasks[input.taskId];
  if (!task || task.status === "ended") throw new Error(`Task ${input.taskId} is not addressable`);
  return transition([
    ...(task.status === "idle" ? [fact("task.resumed", { taskId: task.taskId })] : []),
    ...(call.status === "requested" ? [callStarted(call.callId, { taskId: input.taskId })] : []),
    fact("child.sent", {
      callId: call.callId,
      childDeliveryId: input.childDelivery.deliveryId,
      sessionId: input.childDelivery.sessionId,
    }),
    ...admissionReceipt(view, call.callId, input.receipt),
  ]);
}

export function completeTaskAssignment(
  view: SessionView,
  input: { taskId: string; deliveryId: string; result: TaskResult },
): Transition {
  const task = view.tasks[input.taskId];
  if (!task || task.status !== "running") throw new Error(`Task ${input.taskId} is not running`);
  const { result } = input;
  const child = Object.values(view.childSessions).find(
    (row) => "taskId" in row.owner && row.owner.taskId === task.taskId,
  );
  const callId = child?.deliveries?.at(-1)?.callId ?? task.startedBy.callId;
  return transition([
    fact("task.idled", {
      taskId: task.taskId,
      outcome: result.outcome,
      ...(result.outcome === "failed" ? { error: result.error } : {}),
      ...(result.outcome === "cancelled" ? { reason: result.reason } : {}),
    }),
    // Codex V3: successful workers report through send_message themselves.
    // Completion is activity, never a second copy of the child's final text.
    ...(task.kind === "agent" && result.outcome === "completed"
      ? []
      : [
          fact("delivery.admitted", {
            deliveryId: input.deliveryId,
            source: { taskId: task.taskId, callId },
            parts: [{ kind: "text", text: renderAgentTaskResult(task, result) }],
          }),
        ]),
  ]);
}
