import type { ErrorInfo } from "../../protocol/session-events/envelope.js";
import {
  activeTurn,
  isTurnFollowUp,
  isTaskMessage,
  taskAssignmentTurn,
  callTurn,
  openInteractions,
  queue,
} from "../../protocol/session-projection/selectors.js";
import type { CallRow, ModelRunRow, SessionView, TaskRow } from "../../protocol/session-projection/tables.js";

export const MAX_LENGTH_CONTINUATIONS = 3;

export const LENGTH_CONTINUATION_PROMPT =
  "Your previous response reached the output length limit before finishing. Continue directly from where it stopped and take the next tool call or complete your reply. Do not repeat completed work and do not mention this notice.";

export type SessionAction =
  | {
      readonly type: "apply-steering";
      readonly turnId: string;
      readonly deliveryIds: readonly string[];
      readonly callIds: readonly string[];
      readonly interactionIds: readonly string[];
    }
  | { readonly type: "receive-task-messages"; readonly turnId: string; readonly deliveryIds: readonly string[] }
  | { readonly type: "invoke-model"; readonly turnId: string; readonly stepNumber: number }
  | {
      readonly type: "continue-model";
      readonly turnId: string;
      readonly stepNumber: number;
      readonly continuation: number;
      readonly prompt: string;
    }
  | { readonly type: "resume-model"; readonly turnId: string; readonly modelRunId: string; readonly attempt: number }
  | { readonly type: "execute-calls"; readonly turnId: string; readonly callIds: readonly string[] }
  | { readonly type: "dispatch-client"; readonly turnId: string; readonly callIds: readonly string[] }
  | { readonly type: "reconcile-effect"; readonly turnId: string; readonly effectId: string; readonly callId: string }
  | { readonly type: "wait-interaction"; readonly turnId: string; readonly interactionIds: readonly string[] }
  | { readonly type: "wait-client"; readonly turnId: string; readonly callIds: readonly string[] }
  | { readonly type: "interrupt-call"; readonly turnId: string; readonly callId: string; readonly attemptId: string }
  | { readonly type: "wait-execution"; readonly turnId: string; readonly callIds: readonly string[] }
  | { readonly type: "wait-tasks"; readonly turnId: string; readonly taskIds: readonly string[] }
  | { readonly type: "cancel-turn"; readonly turnId: string; readonly reason: string }
  | { readonly type: "fail-turn"; readonly turnId: string; readonly error: ErrorInfo }
  | { readonly type: "invoke-title-model"; readonly turnId: string; readonly changeId: string }
  | { readonly type: "complete-turn"; readonly turnId: string };

/**
 * Pure Eve-style next-action reducer. It reads only the canonical projection;
 * physical ownership, transports and effects are supplied later by Host ports.
 */
export function decideSessionAction(view: Readonly<SessionView>, titleRequested = false): SessionAction {
  const turn = activeTurn(view);
  if (!turn || view.session.status !== "open") throw new Error("Turn execution requires an active owner");

  const turnId = turn.turnId;
  const calls = callsForTurn(view, turnId).filter((call) => call.status !== "settled");

  // An uncertain external effect is always reconciled before any new work.
  const effect = Object.values(view.effects)
    .filter(
      (candidate) =>
        candidate.status === "claimed" &&
        view.calls[candidate.callId]?.executionOwner === "runtime" &&
        callTurn(view, view.calls[candidate.callId]!) === turnId,
    )
    .sort((left, right) => left.introducedAt - right.introducedAt)[0];
  if (effect !== undefined) {
    return { type: "reconcile-effect", turnId, effectId: effect.effectId, callId: effect.callId };
  }

  const runs = modelRunsForTurn(view, turnId);
  const latest = runs.at(-1);
  const steered = latest?.outcome === "interrupted" && latest.finishReason === "steered";
  if (!steered && latest?.status === "settled" && latest.outcome === "interrupted") {
    return { type: "cancel-turn", turnId, reason: latest.error?.message ?? "provider-interrupted" };
  }
  if (!steered && latest?.status === "settled" && latest.outcome !== "completed") {
    return {
      type: "fail-turn",
      turnId,
      error:
        latest.error ??
        ({
          code: latest.outcome === "abandoned" ? "MODEL_RUN_ABANDONED" : "MODEL_RUN_FAILED",
          message: `ModelRun ${latest.modelRunId} ended with ${latest.finishReason ?? latest.outcome ?? "an unknown outcome"}`,
        } satisfies ErrorInfo),
    };
  }

  // Eve admits steering while the Turn is blocked. The Program atomically
  // consumes the Delivery and supersedes the work it interrupts.
  const inbox = queue(view);
  const steering = inbox.filter(({ source }) => isTurnFollowUp(source, turnId));
  if (steering.length > 0) {
    const interactions = openInteractions(view).filter((entry) => ownsTurn(view, entry.subject, turnId));
    return {
      type: "apply-steering",
      turnId,
      deliveryIds: steering.map(({ deliveryId }) => deliveryId),
      callIds: calls.map(({ callId }) => callId),
      interactionIds: interactions.map(({ interactionId }) => interactionId),
    };
  }

  const interactions = openInteractions(view).filter((entry) => ownsTurn(view, entry.subject, turnId));
  if (interactions.length > 0) {
    return {
      type: "wait-interaction",
      turnId,
      interactionIds: interactions.map(({ interactionId }) => interactionId),
    };
  }

  const requested = calls.filter((call) => call.status === "requested");
  const invalidQuestion = requested.find(
    (call) =>
      call.executionOwner === "client" &&
      call.capability.name === "ask_user" &&
      !Object.values(view.interactions).some(
        (interaction) =>
          interaction.request.kind === "question" &&
          "callId" in interaction.subject &&
          interaction.subject.callId === call.callId,
      ),
  );
  if (invalidQuestion !== undefined) {
    return {
      type: "fail-turn",
      turnId,
      error: {
        code: "QUESTION_INTERACTION_MISSING",
        message: `ask_user Call ${invalidQuestion.callId} has no question Interaction`,
      },
    };
  }

  const client = requested.filter((call) => call.executionOwner === "client" && call.capability.name !== "ask_user");
  if (client.length > 0) return { type: "dispatch-client", turnId, callIds: client.map(({ callId }) => callId) };

  const runtime = requested.filter((call) => call.executionOwner === "runtime");
  if (runtime.length > 0) return { type: "execute-calls", turnId, callIds: runtime.map(({ callId }) => callId) };

  const sandboxRetries = calls.filter((call) => {
    if (call.executionOwner !== "runtime" || call.status !== "running") return false;
    const latest = Object.values(view.attempts)
      .filter((attempt) => attempt.callId === call.callId)
      .sort((left, right) => right.ordinal - left.ordinal)[0];
    return latest?.status === "settled" && latest.outcome === "sandbox-denied";
  });
  if (sandboxRetries.length > 0) {
    return { type: "execute-calls", turnId, callIds: sandboxRetries.map(({ callId }) => callId) };
  }

  const unclaimed = Object.values(view.attempts).find(
    (attempt) =>
      attempt.status === "running" &&
      calls.some((call) => call.executionOwner === "runtime" && call.callId === attempt.callId) &&
      !Object.values(view.effects).some((effect) => effect.attemptId === attempt.attemptId),
  );
  if (unclaimed) return { type: "interrupt-call", turnId, callId: unclaimed.callId, attemptId: unclaimed.attemptId };

  const activeClient = calls.filter((call) => call.executionOwner === "client");
  if (activeClient.length > 0)
    return { type: "wait-client", turnId, callIds: activeClient.map(({ callId }) => callId) };
  if (calls.length > 0) return { type: "wait-execution", turnId, callIds: calls.map(({ callId }) => callId) };

  const taskMessages = inbox.filter(({ source }) => isTaskMessage(source));
  if (taskMessages.length)
    return { type: "receive-task-messages", turnId, deliveryIds: taskMessages.map((d) => d.deliveryId) };

  if (latest === undefined) return { type: "invoke-model", turnId, stepNumber: 0 };
  if (latest.status === "requested") {
    return { type: "resume-model", turnId, modelRunId: latest.modelRunId, attempt: 0 };
  }
  if (latest.status === "running") {
    if ((latest.attempt ?? 0) >= 3)
      return {
        type: "fail-turn",
        turnId,
        error: {
          code: "MODEL_INTERRUPTION_LIMIT",
          message: "The provider did not settle after three recovery attempts.",
        },
      };
    return { type: "resume-model", turnId, modelRunId: latest.modelRunId, attempt: (latest.attempt ?? 0) + 1 };
  }

  const issuedCalls = callsForTurn(view, turnId).filter(
    (call) => "modelRunId" in call.owner && call.owner.modelRunId === latest.modelRunId,
  );
  const receivedAfterModel = Object.values(view.deliveries).some(
    (delivery) => delivery.turnId === turnId && (delivery.consumedAt ?? -1) > latest.introducedAt,
  );
  if (issuedCalls.length > 0 || receivedAfterModel) {
    return { type: "invoke-model", turnId, stepNumber: runs.length };
  }

  const tasks = runningTasksForTurn(view, turnId);
  if (tasks.length > 0) return { type: "wait-tasks", turnId, taskIds: tasks.map(({ taskId }) => taskId) };

  if (latest.finishReason === "length") {
    const continuation = latest.continuation?.ordinal ?? 0;
    if (continuation < MAX_LENGTH_CONTINUATIONS) {
      return {
        type: "continue-model",
        turnId,
        stepNumber: runs.length,
        continuation: continuation + 1,
        prompt: LENGTH_CONTINUATION_PROMPT,
      };
    }
  }
  const changeId = `${turnId}:title`;
  if (titleRequested && view.contextChanges[changeId]?.status !== "settled") {
    return { type: "invoke-title-model", turnId, changeId };
  }
  return { type: "complete-turn", turnId };
}

function callsForTurn(view: Readonly<SessionView>, turnId: string): CallRow[] {
  return Object.values(view.calls)
    .filter((call) => callTurn(view, call) === turnId)
    .sort((left, right) => left.ordinal - right.ordinal || left.introducedAt - right.introducedAt);
}

function modelRunsForTurn(view: Readonly<SessionView>, turnId: string): ModelRunRow[] {
  return Object.values(view.modelRuns)
    .filter((run) => "turnId" in run.owner && run.owner.turnId === turnId)
    .sort((left, right) => (left.ordinal ?? left.introducedAt) - (right.ordinal ?? right.introducedAt));
}

function runningTasksForTurn(view: Readonly<SessionView>, turnId: string): TaskRow[] {
  return Object.values(view.tasks)
    .filter((task) => {
      if (task.status !== "running") return false;
      return taskAssignmentTurn(view, task) === turnId;
    })
    .sort((left, right) => left.introducedAt - right.introducedAt);
}

function ownsTurn(
  view: Readonly<SessionView>,
  subject:
    | { readonly turnId: string }
    | { readonly callId: string }
    | { readonly taskId: string }
    | { readonly responseId: string },
  turnId: string,
): boolean {
  if ("turnId" in subject) return subject.turnId === turnId;
  if ("callId" in subject) {
    const call = view.calls[subject.callId];
    return call !== undefined && callTurn(view, call) === turnId;
  }
  if ("taskId" in subject) {
    const task = view.tasks[subject.taskId];
    const call = task === undefined ? undefined : view.calls[task.startedBy.callId];
    return call !== undefined && callTurn(view, call) === turnId;
  }
  const response = view.responses[subject.responseId];
  const interaction = response === undefined ? undefined : view.interactions[response.interactionId];
  return interaction === undefined ? false : ownsTurn(view, interaction.subject, turnId);
}
