import { callSettled, callStarted, toJsonValue } from "#harness/call-facts.js";
import type { ErrorInfo, JsonValue } from "#protocol/session-events/envelope.js";
import type { ClearedBy } from "#protocol/session-events/families/call.js";
import { callTask } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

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
    readonly stream: string;
    readonly deliveryId: string;
  };
}

export type TaskResult =
  | { readonly outcome: "completed"; readonly output?: unknown }
  | { readonly outcome: "failed"; readonly error: ErrorInfo }
  | { readonly outcome: "cancelled"; readonly reason?: string };

/**
 * Starts durable work without settling the canonical Call. The model-visible receipt belongs to
 * the live step only; Task, Call and ChildSession facts remain authoritative until a later result.
 */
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
  const admissionEffects = Object.values(view.effects).filter(
    (effect) => effect.callId === input.callId && effect.status === "claimed",
  );
  const admissionAttempts = Object.values(view.attempts).filter(
    (attempt) => attempt.callId === input.callId && attempt.status === "running",
  );
  return transition([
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
            stream: input.child.stream,
          }),
          fact("child.sent", {
            callId: input.callId,
            childDeliveryId: input.child.deliveryId,
            sessionId: input.child.sessionId,
          }),
        ]),
  ]);
}

/** Attach a later send/follow-up Call to a still-addressable Task. */
export function startTaskCall(
  view: SessionView,
  input: {
    readonly callId: string;
    readonly taskId: string;
    readonly clearedBy?: ClearedBy;
    readonly childDelivery?: { readonly sessionId: string; readonly deliveryId: string };
  },
): Transition {
  const call = view.calls[input.callId];
  if (call === undefined || call.status !== "requested") {
    throw new Error(`Call ${input.callId} is not waiting to start`);
  }
  const task = view.tasks[input.taskId];
  if (task === undefined || task.status === "ended") {
    throw new Error(`Task ${input.taskId} is not addressable`);
  }
  return transition([
    callStarted(input.callId, {
      ...(input.clearedBy === undefined ? {} : { clearedBy: input.clearedBy }),
      taskId: input.taskId,
    }),
    ...(input.childDelivery === undefined
      ? []
      : [
          fact("child.sent", {
            callId: input.callId,
            childDeliveryId: input.childDelivery.deliveryId,
            sessionId: input.childDelivery.sessionId,
          }),
        ]),
  ]);
}

/**
 * Atomically records the durable Task result, ends every currently served Call, and admits one
 * parent Delivery. The Delivery carries only the stable Task identity; its model-facing body is
 * deterministically rebuilt from the settled CallResult when consumed.
 */
export function settleTask(
  view: SessionView,
  input: {
    readonly taskId: string;
    readonly callIds: readonly string[];
    readonly deliveryId: string;
    readonly endTask: boolean;
    readonly result: TaskResult;
    readonly consume?: {
      readonly turnId: string;
      readonly parts: readonly { readonly kind: "text"; readonly text: string }[];
    };
  },
): Transition {
  const task = view.tasks[input.taskId];
  if (task === undefined || task.status === "ended") {
    throw new Error(`Task ${input.taskId} is not running`);
  }
  if (view.deliveries[input.deliveryId] !== undefined) {
    throw new Error(`Delivery ${input.deliveryId} already exists`);
  }
  const seen = new Set<string>();
  const calls = input.callIds.map((callId) => {
    if (seen.has(callId)) throw new Error(`Call ${callId} was listed more than once`);
    seen.add(callId);
    const call = view.calls[callId];
    if (call === undefined || call.status === "settled" || callTask(view, call) !== input.taskId) {
      throw new Error(`Call ${callId} is not running for Task ${input.taskId}`);
    }
    return call;
  });
  if (calls.length === 0) throw new Error(`Task ${input.taskId} has no running Calls`);
  const firstCallId = calls[0]!.callId;
  const output = input.result.outcome === "completed" ? input.result.output : undefined;
  return transition([
    ...calls.map((call, index) =>
      callSettled({
        callId: call.callId,
        outcome: input.result.outcome === "cancelled" ? "interrupted" : input.result.outcome,
        ...(input.result.outcome === "failed" ? { error: input.result.error } : {}),
        ...(input.result.outcome === "cancelled" ? { reason: input.result.reason ?? "task-cancelled" } : {}),
        ...(index === 0 && output !== undefined ? { output } : {}),
        ...(index > 0 && output !== undefined ? { outputOf: { callId: firstCallId } } : {}),
      }),
    ),
    ...(input.endTask
      ? [
          fact("task.ended", {
            taskId: input.taskId,
            outcome: input.result.outcome,
            ...(input.result.outcome === "failed" ? { error: input.result.error } : {}),
            ...(input.result.outcome === "cancelled" ? { reason: input.result.reason ?? "task-cancelled" } : {}),
          }),
        ]
      : []),
    fact("delivery.admitted", {
      deliveryId: input.deliveryId,
      source: { callId: firstCallId, taskId: input.taskId },
    }),
    ...(input.consume === undefined
      ? []
      : [
          fact("delivery.consumed", {
            deliveryId: input.deliveryId,
            parts: input.consume.parts,
            turnId: input.consume.turnId,
          }),
        ]),
  ]);
}

export function taskResultValue(view: SessionView, deliveryId: string): JsonValue {
  const delivery = view.deliveries[deliveryId];
  const source = delivery?.source;
  if (source === undefined || !("taskId" in source)) {
    throw new Error(`Delivery ${deliveryId} is not a Task result`);
  }
  const task = view.tasks[source.taskId];
  if (task === undefined) throw new Error(`Task ${source.taskId} does not exist`);
  const call = view.calls[source.callId];
  if (call === undefined || call.status !== "settled") {
    throw new Error(`Task result Delivery ${deliveryId} has no settled Call`);
  }
  if (call.outcome === "completed") return call.output ?? null;
  return toJsonValue({
    error: call.error?.message ?? call.reason ?? `Task ${source.taskId} ${call.outcome ?? "failed"}`,
    outcome: call.outcome ?? "failed",
  });
}

/** End an idle Task without inventing a result Delivery. */
export function endTask(
  view: SessionView,
  input: {
    readonly taskId: string;
    readonly result:
      | Exclude<TaskResult, { readonly outcome: "completed" }>
      | {
          readonly outcome: "completed";
        };
  },
): Transition {
  const task = view.tasks[input.taskId];
  if (task === undefined || task.status === "ended") {
    throw new Error(`Task ${input.taskId} is not running`);
  }
  const openCalls = Object.values(view.calls).filter(
    (call) => call.status !== "settled" && callTask(view, call) === input.taskId,
  );
  if (openCalls.length > 0) throw new Error(`Task ${input.taskId} still serves running Calls`);
  return transition([
    fact("task.ended", {
      taskId: input.taskId,
      outcome: input.result.outcome,
      ...(input.result.outcome === "failed" ? { error: input.result.error } : {}),
      ...(input.result.outcome === "cancelled" ? { reason: input.result.reason ?? "task-cancelled" } : {}),
    }),
  ]);
}
