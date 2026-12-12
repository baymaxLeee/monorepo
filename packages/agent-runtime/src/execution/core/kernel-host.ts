import { decideAfterModel } from "#kernel/after-model.js";
import type { ContinuationSummary } from "#kernel/continuation.js";
import { decideNext, parksBeforeTurn, queueTurnInputFirst, type KernelSnapshot } from "#kernel/decide.js";
import { interruptedBatch } from "#kernel/interrupted-batch.js";
import { callsForTurn, modelRunsForTurn, runningTasksForTurn, awaitingProvider } from "#kernel/projection.js";
import { sessionWait } from "#kernel/wait.js";

import { prepareBoundary } from "../../harness/inbox.js";
import type { ErrorInfo } from "../../protocol/session-events/envelope.js";
import { activeTurn, openInteractions, subjectTurn } from "../../protocol/session-projection/selectors.js";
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
  const calls = callsForTurn(view, turnId).filter((call) => call.status !== "settled");

  const interrupted = interruptedBatch(view, turnId, calls);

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

  const { steering, mailbox } = prepareBoundary(view, turnId);
  const interactions = openInteractions(view).filter((entry) => subjectTurn(view, entry) === turnId);
  const interactionIds = interactions.map((row) => row.interactionId);
  const local = calls.filter((call) => call.executionOwner !== "provider");
  const approvedCount = local.filter((call) =>
    Object.values(view.interactions).some(
      (row) =>
        "callId" in row.subject &&
        row.subject.callId === call.callId &&
        row.request.kind === "approval" &&
        row.status === "settled" &&
        row.outcome === "accepted",
    ),
  ).length;
  const continuations: ContinuationSummary[] = interrupted
    ? [{ callId: interrupted.callId, kind: interrupted.type, onSteer: "keep", version: 1 }]
    : interactions.flatMap((row): ContinuationSummary[] =>
        row.request.kind === "client-result" && "callId" in row.subject
          ? [
              {
                callId: row.subject.callId,
                kind: row.request.kind,
                onSteer: "cancel",
                version: row.subjectRevision,
                waiting: { hookTokens: [row.interactionId] },
              },
            ]
          : [],
      );
  const workingTaskIds = runningTasksForTurn(view, turnId).map((task) => task.taskId);
  const canReceiveMail = local.length === 0 && interactions.length === 0 && (!latest || latest.status === "settled");
  const after = latest?.status === "settled" ? afterModel(view, turnId, latest, workingTaskIds) : undefined;
  const retryLength =
    after?.kind === "settle_turn" &&
    after.retry === "length" &&
    (latest?.continuation?.ordinal ?? 0) < MAX_LENGTH_CONTINUATIONS;
  const snapshot: KernelSnapshot = {
    activeTurnId: turnId,
    awaitsProviderToolResult: awaitingProvider(view, turnId),
    continuations,
    workingTaskIds,
    blocked: false,
    hasQueuedClientContext: false,
    endingStepCommitted: !!after && after.kind !== "continue" && !retryLength && !steered && !calls.length,
    queuedMessagePresent: steering.length > 0,
    hasQueuedTurnInput: steering.length > 0 || (canReceiveMail && mailbox.length > 0),
  };
  // Input has already been admitted to this journal. Leave it there
  // until the approved work or deferred provider response is committed.
  const queued = queueTurnInputFirst(snapshot, { approvedCount, settledApprovals: false });
  if (queued && steering.length && !interrupted) {
    const pending = interactions.filter((entry) => entry.request.kind === "approval" && "callId" in entry.subject);
    if (pending.length)
      return {
        type: "apply-steering",
        turnId,
        deliveryIds: [],
        callIds: [],
        interactionIds: pending.map((row) => row.interactionId),
      };
  }
  const steerable = !queued && snapshot.queuedMessagePresent;
  const wait = sessionWait(
    {
      activeTurnId: turnId,
      hasQueuedTurnInput: steerable,
      hasOtherPersonWait: false,
      ownOpenRequestIds: new Set(interactionIds),
      taskCallIds: [],
      tables: view,
    },
    0,
    continuations,
  );
  const beforeTurn = { ...snapshot, queuedMessagePresent: steerable, blocked: wait.kind === "waiting" };
  const park: SessionAction = { type: "wait-interaction", turnId, interactionIds };
  if (parksBeforeTurn(beforeTurn, approvedCount)) return park;
  if (!interrupted && !steerable && !beforeTurn.blocked && local.length) {
    return runtimeWork(view, turnId, local);
  }

  const next = decideNext(beforeTurn, { hasTurnMessages: false, runtimeEndsTurn: false });
  switch (next.kind) {
    case "resume_continuation":
      if (!interrupted || interrupted.callId !== next.callId) throw new Error("Missing interrupted work");
      return interrupted;
    case "park":
      return park;
    case "yield_queued":
    case "cancel_continuation":
      if (steerable)
        return {
          type: "apply-steering",
          turnId,
          deliveryIds: steering,
          callIds: calls.map((row) => row.callId),
          interactionIds,
        };
      return { type: "receive-task-messages", turnId, deliveryIds: mailbox };
    case "hold":
      return { type: "wait-tasks", turnId, taskIds: next.taskIds };
    case "settle_turn":
      return { type: "complete-turn", turnId };
    case "call_model": {
      if (latest && latest.status !== "settled") {
        return {
          type: "resume-model",
          turnId,
          modelRunId: latest.modelRunId,
          attempt: latest.status === "requested" ? 0 : (latest.attempt ?? 0) + 1,
        };
      }
      if (retryLength)
        return {
          type: "continue-model",
          turnId,
          stepNumber: runs.length,
          continuation: (latest?.continuation?.ordinal ?? 0) + 1,
          prompt: LENGTH_CONTINUATION_PROMPT,
        };
      return { type: "invoke-model", turnId, stepNumber: runs.length };
    }
  }
}

function afterModel(
  view: SessionView,
  turnId: string,
  latest: ReturnType<typeof modelRunsForTurn>[number],
  workingTaskIds: string[],
) {
  const issuedCalls = callsForTurn(view, turnId).filter(
    (call) => "modelRunId" in call.owner && call.owner.modelRunId === latest.modelRunId,
  );
  const receivedAfterModel = Object.values(view.deliveries).some(
    (delivery) => delivery.turnId === turnId && (delivery.consumedAt ?? -1) > latest.introducedAt,
  );
  const lastOutcome = Math.max(
    -1,
    ...Object.values(view.calls)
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
    calledFinalOutput: false,
    endsTurn: false,
    finishReason: latest.finishReason,
    hasQueuedTurnInput: receivedAfterModel,
    lastResponseRoleIsTool: issuedCalls.some((call) => !call.providerResult) && latest.finishReason !== "length",
    outcomeEndsResponse: latest.finishReason !== "length" && lastOutcome > lastText,
    workingTaskIds,
  });
}
