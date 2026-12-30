import { canonicalDigest } from "#protocol/canonical.js";
import type { Cause, ErrorInfo, UserPart } from "#protocol/session-events/envelope.js";
import type { Fact } from "#protocol/session-events/facts.js";
import type { DeliveryAdmittedData, ImportedMessage } from "#protocol/session-events/families/delivery.js";
import type {
  SessionStartedData,
  SessionPredecessor,
  TraceContext,
} from "#protocol/session-events/families/session.js";
import {
  activeTurn,
  isAgentMailboxMessage,
  isProgramCall,
  isTurnFollowUp,
  openWork,
} from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { callStarted } from "../call-facts.js";
import { settleApprovals } from "../hitl/approvals.js";
import { closeUnder, supersede } from "./cascade.js";
import { fact, transition, type Transition } from "./commit.js";

/** Public Turn identity for a delivery, shared by direct admission, queue and history import. */
export function turnIdForDelivery(sessionId: string, deliveryId: string): string {
  return canonicalDigest({ sessionId, deliveryId }).slice(0, 32);
}

export interface ConsumedDelivery {
  readonly deliveryId: string;
  readonly parts: readonly UserPart[];
  readonly history?: readonly ImportedMessage[];
}

export type NewTurnDelivery = ConsumedDelivery & Omit<DeliveryAdmittedData, "history" | "parts">;

function followedTurn(view: SessionView): string | null {
  if (view.selection === null) return null;
  return view.selection?.turnId ?? view.session.latestTurnId ?? null;
}

function waitingDeliveries(view: SessionView, deliveries: readonly ConsumedDelivery[]): readonly ConsumedDelivery[] {
  return deliveries.filter(({ deliveryId }) => view.deliveries[deliveryId]?.status === "admitted");
}

function consumed(delivery: ConsumedDelivery, turnId: string): Fact {
  return fact("delivery.consumed", {
    deliveryId: delivery.deliveryId,
    history: delivery.history?.length === 0 ? undefined : delivery.history,
    parts: delivery.parts,
    turnId,
  });
}

function initialTitle(view: SessionView, turnId: string, delivery?: ConsumedDelivery, principal?: string): Fact[] {
  if (view.session.title || !delivery || principal !== "user" || view.session.parent || delivery.history?.length)
    return [];
  const text = delivery.parts
    .flatMap((part) => (part.kind === "text" ? [part.text] : []))
    .join(" ")
    .trim();
  const filenames = delivery.parts.flatMap((part) => (part.kind === "file" ? [part.filename?.trim() || "附件"] : []));
  const preview = (text || filenames.join("、")).replace(/\s+/gu, " ").trim();
  return preview ? [fact("session.title-set", { text: Array.from(preview).slice(0, 80).join(""), turnId })] : [];
}

/** Start a logical Turn and consume the deliveries that caused it. */
export function receive(
  view: SessionView,
  input: {
    readonly turnId: string;
    readonly deliveries?: readonly ConsumedDelivery[];
    readonly cause?: Cause;
    readonly parent?: { readonly sessionId: string; readonly callId: string };
    readonly predecessor?: SessionPredecessor;
    readonly trace?: TraceContext;
  },
): Transition {
  if (view.session.status === "ended") throw new Error("cannot start a Turn in an ended session");
  if (activeTurn(view) !== undefined) {
    throw new Error("a new Turn cannot start while another Turn is active");
  }
  const deliveries = waitingDeliveries(view, input.deliveries ?? []);
  const first = deliveries[0];
  const cause = first === undefined ? (input.cause ?? { policy: "system" }) : { deliveryId: first.deliveryId };
  return transition([
    ...(view.session.status === "new"
      ? [
          fact("session.started", {
            parent: input.parent,
            predecessor: input.predecessor,
            trace: input.trace,
          }),
        ]
      : []),
    fact("turn.started", {
      cause,
      follows: followedTurn(view),
      trace: input.trace,
      turnId: input.turnId,
    }),
    ...deliveries.map((delivery) => consumed(delivery, input.turnId)),
    ...initialTitle(
      view,
      input.turnId,
      first,
      first && !input.parent ? view.deliveries[first.deliveryId]?.principal?.type : undefined,
    ),
  ]);
}

/**
 * Admit one user delivery and start the logical Turn that consumes it in one
 * Session commit. This is the canonical interactive entry point: transports
 * must not persist a user message first and create its Turn later.
 */
export function admitAndReceive(
  view: SessionView,
  input: {
    readonly turnId: string;
    readonly delivery: NewTurnDelivery;
    readonly start?: SessionStartedData;
    readonly trace?: TraceContext;
    readonly follows?: string | null;
  },
): Transition | { readonly replayOf: string } {
  const existingTurn = view.turns[input.turnId];
  const existingDelivery = view.deliveries[input.delivery.deliveryId];
  if (existingTurn !== undefined || existingDelivery !== undefined) {
    if (
      existingTurn?.cause !== undefined &&
      "deliveryId" in existingTurn.cause &&
      existingTurn.cause.deliveryId === input.delivery.deliveryId &&
      existingDelivery?.turnId === input.turnId
    ) {
      return { replayOf: input.turnId };
    }
    throw new Error("Turn or delivery identity was reused for another command");
  }
  if (view.session.status === "ended") throw new Error("cannot start a Turn in an ended session");
  if (activeTurn(view) !== undefined) {
    throw new Error("a new Turn cannot start while another Turn is active");
  }
  const { deliveryId, history, parts, principal, requestDigest, source } = input.delivery;
  return transition([
    ...(view.session.status === "new" ? [fact("session.started", input.start ?? { trace: input.trace })] : []),
    fact("delivery.admitted", { deliveryId, principal, requestDigest, source }),
    fact("turn.started", {
      cause: { deliveryId },
      follows: input.follows === undefined ? followedTurn(view) : input.follows,
      trace: input.trace,
      turnId: input.turnId,
    }),
    fact("delivery.consumed", {
      deliveryId,
      history: history?.length === 0 ? undefined : history,
      parts,
      turnId: input.turnId,
    }),
    ...initialTitle(view, input.turnId, input.delivery, input.start?.parent ? undefined : principal?.type),
  ]);
}

/** Durable steering/queue admission. Kernel.next() alone decides whether the
 * Delivery joins the active Turn or starts the next one. */
export function admitTurnInput(
  view: SessionView,
  input: {
    readonly turnId: string;
    readonly deliveryId: string;
    readonly mode: "follow-up" | "next-turn";
    readonly parts: readonly UserPart[];
    readonly principal: DeliveryAdmittedData["principal"];
  },
): Transition | { readonly replayOf: string } {
  const existing = view.deliveries[input.deliveryId];
  const source = { turnInput: input.mode, targetTurnId: input.turnId };
  if (existing !== undefined) {
    if (
      existing.source !== undefined &&
      "turnInput" in existing.source &&
      existing.source.turnInput === input.mode &&
      existing.source.targetTurnId === input.turnId &&
      canonicalDigest(existing.parts ?? []) === canonicalDigest(input.parts)
    ) {
      return { replayOf: input.deliveryId };
    }
    throw new Error("Turn input identity was reused for another Delivery");
  }
  if (view.turns[input.turnId]?.status !== "running") {
    throw new Error("Turn input requires the active logical Turn");
  }
  return transition([
    fact("delivery.admitted", {
      deliveryId: input.deliveryId,
      parts: input.parts,
      principal: input.principal,
      source,
    }),
  ]);
}

export function selectSessionHistory(
  view: SessionView,
  input: { readonly changeId: string; readonly turnId: string | null },
): Transition {
  if (input.turnId !== null && view.turns[input.turnId]?.status !== "settled") {
    throw new Error("history selection requires a settled Turn");
  }
  return transition([
    fact("context.started", { changeId: input.changeId, kind: "history-selection" }),
    fact("context.settled", {
      changeId: input.changeId,
      kind: "history-selection",
      outcome: "completed",
      selects: input.turnId === null ? null : { turnId: input.turnId },
    }),
  ]);
}

/** Task activity enters model context after outstanding Calls and Interactions reach a boundary. */
export function receiveTaskMessages(view: SessionView, turnId: string, deliveryIds: readonly string[]): Transition {
  if (activeTurn(view)?.turnId !== turnId) throw new Error(`Turn ${turnId} is not active`);
  return transition(
    deliveryIds.map((deliveryId) => {
      const delivery = view.deliveries[deliveryId];
      if (delivery?.status !== "admitted" || !isAgentMailboxMessage(delivery.source)) {
        throw new Error(`Agent mailbox Delivery ${deliveryId} is not waiting`);
      }
      return consumed({ deliveryId, parts: delivery.parts ?? [], history: delivery.history }, turnId);
    }),
  );
}

/**
 * Admit steering at a Turn boundary. The interrupted work is closed in the
 * same semantic commit that consumes the steering Delivery, so recovery can
 * never observe both an old blocked Call and the new instruction as runnable.
 */
export function steer(
  view: SessionView,
  input: {
    readonly turnId: string;
    readonly deliveryIds: readonly string[];
    readonly callIds: readonly string[];
    readonly interactionIds: readonly string[];
  },
): Transition {
  const turn = activeTurn(view);
  if (turn?.turnId !== input.turnId) throw new Error(`Turn ${input.turnId} is not active`);
  const deliveries = input.deliveryIds.map((deliveryId) => {
    const delivery = view.deliveries[deliveryId];
    if (delivery?.status !== "admitted" || !isTurnFollowUp(delivery.source, input.turnId)) {
      throw new Error(`Delivery ${deliveryId} is not a pending follow-up for Turn ${input.turnId}`);
    }
    return consumed({ deliveryId, parts: delivery.parts ?? [], history: delivery.history }, input.turnId);
  });
  const approvals = settleApprovals(view, input.interactionIds);
  if (!deliveries.length && !input.interactionIds.length) throw new Error("Steering requires a pending follow-up");
  const withdrawn = new Set(
    approvals.flatMap((event) => (event.type === "interaction.settled" ? [event.data.interactionId] : [])),
  );
  const denied = new Set(approvals.flatMap((event) => (event.type === "call.settled" ? [event.data.callId] : [])));
  const work = deliveries.length ? openWork(view, { turnId: input.turnId }) : { contextChanges: [], modelRuns: [] };
  const cancelledChanges = new Set(work.contextChanges.map((change) => change.changeId));
  const generation = work.modelRuns.filter((run) => "turnId" in run.owner);
  // Only a program that has already committed a VM cursor can keep working.
  // An unstarted sibling still belongs to the superseded model response.
  const keep = new Set<string>();
  const background: Fact[] = [];
  if (deliveries.length) {
    for (const id of input.callIds) {
      const call = view.calls[id];
      if (!call || !isProgramCall(call)) continue;
      const batch = Object.values(view.calls).filter(
        (child) => "callId" in child.owner && child.owner.callId === id && child.program,
      );
      if (!batch.some((child) => child.program?.cursorDigest)) continue;
      if (!call.taskId) {
        if (input.interactionIds.length) continue;
        const taskId = canonicalDigest({ turnId: input.turnId, callId: id });
        background.push(
          fact("task.started", { taskId, name: call.capability.name, kind: "tool", startedBy: { callId: id } }),
          callStarted(id, { taskId }),
        );
      }
      keep.add(id);
      for (const child of batch) {
        if (
          !input.interactionIds.some((key) => {
            const subject = view.interactions[key]?.subject;
            return subject && "callId" in subject && subject.callId === child.callId;
          })
        )
          keep.add(child.callId);
      }
    }
  }
  const closing = supersede(
    view,
    (ref) =>
      (ref.family === "contextChange" && cancelledChanges.has(ref.id)) ||
      (ref.family === "interaction" && !withdrawn.has(ref.id) && input.interactionIds.includes(ref.id)) ||
      (ref.family === "call" && !denied.has(ref.id) && !keep.has(ref.id) && input.callIds.includes(ref.id)),
    "steered",
  );
  return transition([
    ...approvals,
    ...background,
    ...closing,
    ...generation.map(({ modelRunId }) =>
      fact("model.settled", { modelRunId, outcome: "interrupted", finishReason: "steered" }),
    ),
    ...deliveries,
  ]);
}

function settleConsumedDeliveries(view: SessionView, turnId: string): Fact[] {
  return Object.values(view.deliveries)
    .filter((delivery) => delivery.turnId === turnId && delivery.status === "consumed")
    .map((delivery) =>
      fact("delivery.settled", {
        deliveryId: delivery.deliveryId,
        outcome: "handled",
        turnId,
      }),
    );
}

export function completeTurn(view: SessionView, turnId: string, reply?: readonly string[]): Transition {
  const turn = view.turns[turnId];
  if (turn === undefined || turn.status === "settled") throw new Error(`Turn ${turnId} is not active`);
  const open = openWork(view, { turnId });
  if (open.tasks.some((task) => task.status === "running" && task.kind === "agent")) {
    throw new Error(`Turn ${turnId} still owns running delegated tasks`);
  }
  if (
    open.calls.length > 0 ||
    open.contextChanges.length > 0 ||
    open.deliveries.some((delivery) => delivery.status === "admitted") ||
    open.interactions.length > 0 ||
    open.responses.length > 0 ||
    open.modelRuns.length > 0 ||
    open.tasks.some((task) => task.status === "running" && task.kind !== "agent")
  ) {
    throw new Error(`Turn ${turnId} still owns open work`);
  }
  return transition([
    ...settleConsumedDeliveries(view, turnId),
    fact("turn.settled", { outcome: "completed", reply, turnId }),
  ]);
}

function cancelAssignments(view: SessionView, turnId: string, reason: string) {
  return openWork(view, { turnId })
    .tasks.filter((task) => task.kind !== "agent")
    .map((task) => fact("task.ended", { taskId: task.taskId, outcome: "cancelled", reason }));
}

export function failTurn(view: SessionView, turnId: string, error: ErrorInfo): Transition {
  const turn = view.turns[turnId];
  if (turn === undefined || turn.status === "settled") throw new Error(`Turn ${turnId} is not active`);
  return transition([
    ...Object.values(view.deliveries)
      .filter(
        (d) =>
          d.status === "admitted" &&
          d.source &&
          "turnInput" in d.source &&
          d.source.turnInput === "follow-up" &&
          d.source.targetTurnId === turnId,
      )
      .map((d) =>
        fact("delivery.settled", { deliveryId: d.deliveryId, outcome: "failed", reason: "turn-failed", turnId }),
      ),
    ...cancelAssignments(view, turnId, "turn-failed"),
    ...closeUnder(view, { family: "turn", id: turnId }, "turn-failed"),
    fact("turn.settled", { error, outcome: "failed", turnId }),
  ]);
}

export function cancelTurn(view: SessionView, turnId: string, reason: string): Transition {
  const turn = view.turns[turnId];
  if (turn === undefined || turn.status === "settled") throw new Error(`Turn ${turnId} is not active`);
  const undelivered = Object.values(view.deliveries)
    .filter(
      (delivery) =>
        delivery.source !== undefined &&
        "turnInput" in delivery.source &&
        ((delivery.turnId === turnId && delivery.status === "consumed") ||
          (delivery.status === "admitted" &&
            delivery.source.turnInput === "follow-up" &&
            delivery.source.targetTurnId === turnId)),
    )
    .map((delivery) => delivery.deliveryId);
  const undeliveredSet = new Set(undelivered);
  const closed = closeUnder(view, { family: "turn", id: turnId }, reason).filter(
    (event) =>
      event.type !== "delivery.settled" ||
      !undeliveredSet.has((event.data as { readonly deliveryId: string }).deliveryId),
  );
  return transition([
    ...undelivered.map((deliveryId) =>
      fact("delivery.settled", {
        deliveryId,
        outcome: "ignored",
        reason: "aborted",
        turnId,
      }),
    ),
    ...cancelAssignments(view, turnId, reason),
    ...closed,
    fact("turn.settled", { outcome: "cancelled", turnId }),
  ]);
}
