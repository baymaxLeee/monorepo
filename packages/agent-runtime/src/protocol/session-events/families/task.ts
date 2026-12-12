import { z } from "zod";

import { TASK_OUTCOMES } from "../catalog.js";
import { conforming, envelopeOf, errorInfo, id } from "../common.js";
import type { Envelope, ErrorInfo } from "../envelope.js";

/** The payload of `task.started`: a call started a task, such as a subagent or an authored tool. */
export interface TaskStartedData {
  readonly taskId: string;
  /** The call that started the task; it also gets `call.started {taskId}`. */
  readonly startedBy: { readonly callId: string };
  /** `agent` for a subagent, `tool` for an authored tool. */
  readonly kind: "agent" | "tool";
  readonly name: string;
}

/** How one task assignment completed, or how the task actor finally ended. */
export type TaskOutcome = "completed" | "failed" | "cancelled";

/** The payload of `task.idled`: the current assignment completed, but the task remains addressable. */
export interface TaskIdledData {
  readonly taskId: string;
  readonly outcome: TaskOutcome;
  readonly reason?: string;
  readonly error?: ErrorInfo;
}

/** The payload of `task.resumed`: a later Call assigned more work to the same task actor. */
export interface TaskResumedData {
  readonly taskId: string;
}

/** The payload of `task.ended`: a task ends, with its outcome. */
export interface TaskEndedData {
  readonly taskId: string;
  readonly outcome: TaskOutcome;
  /** Open: why a task was cancelled, such as `task-cancel`, `turn-cancelled`, or `session-ended`. */
  readonly reason?: string;
  readonly error?: ErrorInfo;
}

/** The fact that introduces a task. */
export type TaskStarted = Envelope<"task.started", TaskStartedData>;
/** A task completed one assignment and may accept another. */
export type TaskIdled = Envelope<"task.idled", TaskIdledData>;
/** An idle task accepted another assignment. */
export type TaskResumed = Envelope<"task.resumed", TaskResumedData>;
/** A task ends once; individual calls it serves settle separately with `call.settled`. */
export type TaskEnded = Envelope<"task.ended", TaskEndedData>;
/** Any fact in the `task` family. */
export type TaskFact = TaskStarted | TaskIdled | TaskResumed | TaskEnded;

export const taskSchemas = {
  "task.idled": envelopeOf(
    "task.idled",
    conforming<TaskIdledData>()(
      z.strictObject({
        error: errorInfo.optional(),
        outcome: z.enum(TASK_OUTCOMES),
        reason: z.string().optional(),
        taskId: id,
      }),
    ),
  ),
  "task.resumed": envelopeOf(
    "task.resumed",
    conforming<TaskResumedData>()(
      z.strictObject({
        taskId: id,
      }),
    ),
  ),
  "task.ended": envelopeOf(
    "task.ended",
    conforming<TaskEndedData>()(
      z.strictObject({
        error: errorInfo.optional(),
        outcome: z.enum(TASK_OUTCOMES),
        reason: z.string().optional(),
        taskId: id,
      }),
    ),
  ),
  "task.started": envelopeOf(
    "task.started",
    conforming<TaskStartedData>()(
      z.strictObject({
        kind: z.enum(["agent", "tool"]),
        name: z.string(),
        startedBy: z.strictObject({ callId: id }),
        taskId: id,
      }),
    ),
  ),
};
