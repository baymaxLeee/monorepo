import { decideAfterModel } from "#kernel/after-model.js";
import { decideNext } from "#kernel/decide.js";
import { interruptedBatch } from "#kernel/interrupted-batch.js";
import { callsForTurn, modelRunsForTurn, runningTasksForTurn } from "#kernel/projection.js";

import { prepareBoundary } from "../../harness/inbox.js";
import type { ErrorInfo } from "../../protocol/session-events/envelope.js";
import {
  activeTurn,
  isTaskMessage,
  isTurnFollowUp,
  openInteractions,
  subjectTurn,
} from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { runtimeWork } from "./runtime-work.js";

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
  | { readonly type: "reconcile-effect"; readonly turnId: string; readonly effectId: string; readonly callId: string }
  | { readonly type: "wait-interaction"; readonly turnId: string; readonly interactionIds: readonly string[] }
  | { readonly type: "interrupt-call"; readonly turnId: string; readonly callId: string; readonly attemptId: string }
  | { readonly type: "wait-tasks"; readonly turnId: string; readonly taskIds: readonly string[] }
  | { readonly type: "cancel-turn"; readonly turnId: string; readonly reason: string }
  | { readonly type: "fail-turn"; readonly turnId: string; readonly error: ErrorInfo }
  | { readonly type: "complete-turn"; readonly turnId: string };

/**
 * Pure next-action reducer. It reads only the canonical projection;
 * physical ownership, transports and effects are supplied later by Host ports.
 */
export function driveKernel(view: Readonly<SessionView>): SessionAction {
  const turn = activeTurn(view);
  if (!turn || view.session.status !== "open") throw new Error("Turn execution requires an active owner");

  const turnId = turn.turnId;
  const turnCalls = callsForTurn(view, turnId);
  const calls = turnCalls.filter((call) => call.status !== "settled");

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

  const interrupted = interruptedBatch(view, turnId, calls);
  if (interrupted) return interrupted;

  const { steering, mailbox } = prepareBoundary(view, turnId);
  const interactions = openInteractions(view).filter((entry) => subjectTurn(view, entry) === turnId);
  const local = calls.filter((call) => call.executionOwner !== "provider");
  const awaitsProvider = local.length !== calls.length;
  const hasApprovedCall =
    steering.length > 0 &&
    local.length > 0 &&
    Object.values(view.interactions).some((row) => {
      if (row.request.kind !== "approval" || row.outcome !== "accepted" || !("callId" in row.subject)) return false;
      const call = view.calls[row.subject.callId];
      return call !== undefined && call.status !== "settled" && subjectTurn(view, row) === turnId;
    });
  // Give a newly consumed follow-up one model step ahead of the saved VM.
  // Resuming that step after a restart must make the same decision.
  const yieldPrograms =
    !steering.length &&
    local.some((call) => call.taskId && view.tasks[call.taskId]?.kind === "tool") &&
    (latest?.status !== "settled" ||
      Object.values(view.deliveries).some(
        (row) => isTurnFollowUp(row.source, turnId) && (row.consumedAt ?? -1) > latest.introducedAt,
      ));
  const next = decideNext({
    pendingInput: steering.length > 0,
    hasApprovedCall,
    awaitsProvider,
    blocked: interactions.length > 0,
    budgetBlocked: interactions.some((row) => row.request.kind === "budget"),
    hasLocalWork: local.length > 0 && !yieldPrograms,
    canReceiveMail: mailbox.length > 0 && (!latest || latest.status === "settled"),
  });
  switch (next) {
    case "park":
      return { type: "wait-interaction", turnId, interactionIds: interactions.map((row) => row.interactionId) };
    case "withdraw":
    case "steer": {
      const pending = new Set(interactions.flatMap(({ subject }) => ("callId" in subject ? [subject.callId] : [])));
      return {
        type: "apply-steering",
        turnId,
        deliveryIds: next === "steer" ? steering : [],
        callIds: local.filter((call) => next === "steer" || pending.has(call.callId)).map((call) => call.callId),
        interactionIds: interactions.map((row) => row.interactionId),
      };
    }
    case "execute":
      return runtimeWork(view, turnId, local);
    case "receive":
      return { type: "receive-task-messages", turnId, deliveryIds: mailbox };
    case "model":
      break;
  }
  if (latest && latest.status !== "settled") {
    return {
      type: "resume-model",
      turnId,
      modelRunId: latest.modelRunId,
      attempt: latest.status === "requested" ? 0 : (latest.attempt ?? 0) + 1,
    };
  }
  if (latest && !steered && !awaitsProvider) {
    const tasks = runningTasksForTurn(view, turnId);
    const after = afterModel(view, turnId, latest, turnCalls, tasks.length > 0);
    if (after === "hold_tasks") return { type: "wait-tasks", turnId, taskIds: tasks.map((task) => task.taskId) };
    const continuation = latest.continuation?.ordinal ?? 0;
    if (after === "retry_length" && continuation < MAX_LENGTH_CONTINUATIONS)
      return {
        type: "continue-model",
        turnId,
        stepNumber: runs.length,
        continuation: continuation + 1,
        prompt: LENGTH_CONTINUATION_PROMPT,
      };
    if (after !== "continue") return { type: "complete-turn", turnId };
  }
  return { type: "invoke-model", turnId, stepNumber: runs.length };
}

function afterModel(
  view: SessionView,
  turnId: string,
  latest: ReturnType<typeof modelRunsForTurn>[number],
  turnCalls: ReturnType<typeof callsForTurn>,
  hasRunningTasks: boolean,
) {
  const issuedCalls = turnCalls.filter(
    (call) => "modelRunId" in call.owner && call.owner.modelRunId === latest.modelRunId,
  );
  const receivedAfterModel = Object.values(view.deliveries).some(
    // A file-only receipt updates the reply but supplies no new model input.
    (delivery) =>
      delivery.turnId === turnId &&
      (delivery.consumedAt ?? -1) > latest.introducedAt &&
      (!isTaskMessage(delivery.source) || !!delivery.parts?.length),
  );
  const lastOutcome = Math.max(
    -1,
    ...turnCalls
      .filter((call) => call.providerResult?.modelRunId === latest.modelRunId)
      .map((call) => call.providerResult!.ordinal),
  );
  const lastText = Math.max(
    -1,
    ...Object.values(view.contentParts)
      .filter(
        (part) =>
          part.modelRunId === latest.modelRunId &&
          part.kind === "text" &&
          typeof part.value === "string" &&
          part.value.trim().length > 0,
      )
      .map((part) => part.ordinal ?? -1),
  );
  return decideAfterModel({
    finishReason: latest.finishReason,
    hasQueuedTurnInput: receivedAfterModel,
    lastResponseRoleIsTool: issuedCalls.some((call) => !call.providerResult) && latest.finishReason !== "length",
    outcomeEndsResponse: latest.finishReason !== "length" && lastOutcome > lastText,
    hasRunningTasks,
  });
}
