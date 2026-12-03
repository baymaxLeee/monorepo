import type { Transition } from "../../harness/session-machine/commit.js";
import {
  settleTask,
  startTask,
  startTaskCall,
  type StartTaskInput,
  type TaskResult,
} from "../../harness/session-machine/tasks.js";
import {
  admitAndReceive,
  admitTurnInput,
  cancelTurn,
  completeTurn,
  failTurn,
  pauseTurn,
  receive,
  selectSessionHistory,
  type NewTurnDelivery,
} from "../../harness/session-machine/transitions.js";
import type { ErrorInfo, Principal, UserPart } from "../../protocol/session-events/envelope.js";
import {
  activeTurn,
  callTurn,
  modelRunTurn,
  openInteractions,
  queue,
} from "../../protocol/session-projection/selectors.js";
import type { CallRow, ModelRunRow, SessionView } from "../../protocol/session-projection/tables.js";

export type SessionKernelAction =
  | { readonly type: "idle"; readonly reason: "new" | "ended" | "quiescent" }
  | { readonly type: "start-turn"; readonly deliveryIds: readonly string[] }
  | { readonly type: "join-turn"; readonly turnId: string; readonly deliveryIds: readonly string[] }
  | { readonly type: "invoke-model"; readonly turnId: string; readonly stepNumber: number }
  | { readonly type: "resume-model"; readonly turnId: string; readonly modelRunId: string; readonly attempt: number }
  | { readonly type: "execute-calls"; readonly turnId: string; readonly callIds: readonly string[] }
  | { readonly type: "dispatch-client"; readonly turnId: string; readonly callIds: readonly string[] }
  | { readonly type: "reconcile-effect"; readonly turnId: string; readonly effectId: string; readonly callId: string }
  | { readonly type: "wait-interaction"; readonly turnId: string; readonly interactionIds: readonly string[] }
  | { readonly type: "wait-client"; readonly turnId: string; readonly callIds: readonly string[] }
  | { readonly type: "wait-execution"; readonly turnId: string; readonly callIds: readonly string[] }
  | { readonly type: "complete-turn"; readonly turnId: string };

export class SessionKernel {
  static acceptedCallApproval(view: Readonly<SessionView>, callId: string) {
    return Object.values(view.interactions)
      .filter(
        (interaction) =>
          interaction.request.kind === "approval" &&
          "callId" in interaction.subject &&
          interaction.subject.callId === callId &&
          interaction.outcome === "accepted" &&
          interaction.approvalPlan !== undefined,
      )
      .sort((left, right) => left.introducedAt - right.introducedAt)
      .at(-1);
  }

  /** Atomic admission command used when the Host must install a fenced
   * physical attempt in the same transaction as the logical Turn. */
  static admitTurn(
    view: SessionView,
    input: { readonly turnId: string; readonly delivery: NewTurnDelivery; readonly follows?: string | null },
  ): Transition | { readonly replayOf: string } {
    return admitAndReceive(view, input);
  }

  static admitTurnInput(
    view: SessionView,
    input: {
      readonly turnId: string;
      readonly deliveryId: string;
      readonly mode: "follow-up" | "next-turn";
      readonly parts: readonly UserPart[];
      readonly principal: Principal;
    },
  ): Transition | { readonly replayOf: string } {
    return admitTurnInput(view, input);
  }

  /** Claim already-admitted ordinary deliveries as one new logical Turn.
   * The Host must commit this transition atomically with a fresh physical
   * attempt; the driver deliberately never performs this claim by itself. */
  static claimQueuedTurn(
    view: SessionView,
    input: { readonly turnId: string; readonly deliveryIds: readonly string[] },
  ): Transition | { readonly replayOf: string } {
    if (view.turns[input.turnId] !== undefined) return { replayOf: input.turnId };
    if (activeTurn(view) !== undefined) throw new Error("cannot claim queued deliveries while a Turn is active");
    if (input.deliveryIds.length === 0) throw new Error("queued Turn requires at least one Delivery");
    return receive(view, {
      turnId: input.turnId,
      deliveries: input.deliveryIds.map((deliveryId) => {
        const delivery = view.deliveries[deliveryId];
        if (delivery === undefined || delivery.status !== "admitted") {
          throw new Error(`Delivery ${deliveryId} is not queued`);
        }
        return { deliveryId, history: delivery.history, parts: delivery.parts ?? [] };
      }),
    });
  }

  static selectHistory(view: SessionView, changeId: string, turnId: string | null): Transition {
    return selectSessionHistory(view, { changeId, turnId });
  }

  static completeTurn(view: SessionView, turnId: string, reply?: readonly string[]): Transition {
    return completeTurn(view, turnId, reply);
  }

  static pauseTurn(turnId: string, interactionIds: readonly string[]): Transition {
    return pauseTurn(turnId, interactionIds);
  }

  static failTurn(view: SessionView, turnId: string, error: ErrorInfo): Transition {
    return failTurn(view, turnId, error);
  }

  static cancelTurn(view: SessionView, turnId: string, reason: string): Transition {
    return cancelTurn(view, turnId, reason);
  }

  static startTask(view: SessionView, input: StartTaskInput): Transition {
    return startTask(view, input);
  }

  static startTaskCall(view: SessionView, input: Parameters<typeof startTaskCall>[1]): Transition {
    return startTaskCall(view, input);
  }

  static settleTask(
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
    return settleTask(view, input);
  }

  static next(view: Readonly<SessionView>): SessionKernelAction {
    if (view.session.status === "new") return { type: "idle", reason: "new" };
    if (view.session.status === "ended") return { type: "idle", reason: "ended" };

    const turn = activeTurn(view);
    if (turn === undefined) {
      const deliveries = queue(view);
      return deliveries.length === 0
        ? { type: "idle", reason: "quiescent" }
        : { type: "start-turn", deliveryIds: [deliveries[0]!.deliveryId] };
    }

    const turnId = turn.turnId;
    const openEffects = Object.values(view.effects)
      .filter(
        (effect) =>
          effect.status === "claimed" &&
          view.calls[effect.callId]?.executionOwner === "runtime" &&
          callTurn(view, view.calls[effect.callId]!) === turnId,
      )
      .sort((a, b) => a.introducedAt - b.introducedAt);
    const effect = openEffects[0];
    if (effect !== undefined) {
      return { type: "reconcile-effect", turnId, effectId: effect.effectId, callId: effect.callId };
    }

    const calls = turnCalls(view, turnId).filter((call) => call.status !== "settled");
    const requested = calls.filter((call) => call.status === "requested");
    const interactions = openInteractions(view).filter((entry) => ownsTurn(view, entry.subject, turnId));
    if (interactions.length > 0) {
      return {
        type: "wait-interaction",
        turnId,
        interactionIds: interactions.map(({ interactionId }) => interactionId),
      };
    }
    const invalidQuestionCall = requested.find(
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
    if (invalidQuestionCall !== undefined) {
      throw new Error(`ask_user Call ${invalidQuestionCall.callId} has no question Interaction`);
    }
    const client = requested.filter((call) => call.executionOwner === "client" && call.capability.name !== "ask_user");
    if (client.length > 0) {
      return { type: "dispatch-client", turnId, callIds: client.map(({ callId }) => callId) };
    }
    const runtime = requested.filter((call) => call.executionOwner === "runtime");
    if (runtime.length > 0) {
      return { type: "execute-calls", turnId, callIds: runtime.map(({ callId }) => callId) };
    }
    const retryable = calls.filter((call) => {
      if (call.executionOwner !== "runtime" || call.status !== "running") return false;
      const latest = Object.values(view.attempts)
        .filter((attempt) => attempt.callId === call.callId)
        .sort((left, right) => right.ordinal - left.ordinal)[0];
      return latest?.status === "settled" && latest.outcome === "sandbox-denied";
    });
    if (retryable.length > 0) {
      return { type: "execute-calls", turnId, callIds: retryable.map(({ callId }) => callId) };
    }
    const activeClient = calls.filter((call) => call.executionOwner === "client");
    if (activeClient.length > 0) {
      return { type: "wait-client", turnId, callIds: activeClient.map(({ callId }) => callId) };
    }
    if (calls.length > 0) {
      return { type: "wait-execution", turnId, callIds: calls.map(({ callId }) => callId) };
    }

    const steering = queue(view).filter(
      (delivery) =>
        delivery.source !== undefined &&
        "control" in delivery.source &&
        delivery.source.control === "turn-input:follow-up",
    );
    if (steering.length > 0) {
      return {
        type: "join-turn",
        turnId,
        deliveryIds: steering.map(({ deliveryId }) => deliveryId),
      };
    }

    const runs = turnModelRuns(view, turnId);
    const latest = runs.at(-1);
    if (latest === undefined) return { type: "invoke-model", turnId, stepNumber: 0 };
    if (latest.status === "requested") {
      return { type: "invoke-model", turnId, stepNumber: latest.ordinal ?? runs.length - 1 };
    }
    if (latest.status === "running") {
      return {
        type: "resume-model",
        turnId,
        modelRunId: latest.modelRunId,
        attempt: (latest.attempt ?? 0) + 1,
      };
    }

    const issuedCalls = turnCalls(view, turnId).filter(
      (call) => "modelRunId" in call.owner && call.owner.modelRunId === latest.modelRunId,
    );
    if (issuedCalls.length > 0) {
      return { type: "invoke-model", turnId, stepNumber: runs.length };
    }
    return { type: "complete-turn", turnId };
  }
}

function turnCalls(view: Readonly<SessionView>, turnId: string): CallRow[] {
  return Object.values(view.calls)
    .filter((call) => callTurn(view, call) === turnId)
    .sort((a, b) => a.ordinal - b.ordinal || a.introducedAt - b.introducedAt);
}

function turnModelRuns(view: Readonly<SessionView>, turnId: string): ModelRunRow[] {
  return Object.values(view.modelRuns)
    .filter((run) => modelRunTurn(view, run.modelRunId) === turnId)
    .sort((a, b) => (a.ordinal ?? a.introducedAt) - (b.ordinal ?? b.introducedAt));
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
  if ("callId" in subject) return callTurn(view, view.calls[subject.callId]!) === turnId;
  if ("taskId" in subject) {
    const task = view.tasks[subject.taskId];
    return task !== undefined && callTurn(view, view.calls[task.startedBy.callId]!) === turnId;
  }
  const response = view.responses[subject.responseId];
  const interaction = response === undefined ? undefined : view.interactions[response.interactionId];
  return interaction === undefined ? false : ownsTurn(view, interaction.subject, turnId);
}
