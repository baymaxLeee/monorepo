import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import type { CallOwner, Capability } from "#protocol/session-events/families/call.js";
import type { InteractionSubject } from "#protocol/session-events/families/interaction.js";
import { displayTitle } from "#protocol/session-projection/display-name.js";
import {
  type Family,
  isOpen,
  openUnder,
  ownerOf,
  type Ref,
  refOf,
  rowOf,
  turnOf,
} from "#protocol/session-projection/tree.js";
import { TASK_INTERRUPT_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";

import type {
  CallRow,
  ContextChangeRow,
  DeliveryRow,
  InteractionRow,
  ContentPartRow,
  ResponseRow,
  ModelRunRow,
  SessionView,
  TaskRow,
  TurnRow,
} from "./tables.js";

export function isTurnFollowUp(source: DeliveryRow["source"], turnId: string) {
  return (
    source !== undefined && "turnInput" in source && source.turnInput === "follow-up" && source.targetTurnId === turnId
  );
}

export function isTaskMessage(source: DeliveryRow["source"]): boolean {
  return source !== undefined && "taskId" in source;
}

export function isAgentMessageSource(
  source: DeliveryRow["source"],
): source is Extract<NonNullable<DeliveryRow["source"]>, { readonly agentMessage: unknown }> {
  return source !== undefined && "agentMessage" in source;
}

/** Inter-agent mailbox input is ordinary mail, not a new assignment. It may join an
 * active Turn at its next safe model boundary or start a Turn after a WakeWorker race. */
export function isAgentMessage(source: DeliveryRow["source"]): boolean {
  return isAgentMessageSource(source);
}

export function isVisibleAgentMessage(
  source: DeliveryRow["source"],
): source is Extract<NonNullable<DeliveryRow["source"]>, { readonly agentMessage: unknown }> {
  return isAgentMessageSource(source) && source.agentMessage.sender === "parent";
}

export function isAgentMailboxMessage(source: DeliveryRow["source"]): boolean {
  return isTaskMessage(source) || isAgentMessage(source);
}

/** Task mail waits for an active Turn. Directed follow-ups belong to their existing Turn. */
export function canStartTurn(delivery: DeliveryRow): boolean {
  const { source } = delivery;
  if (isTaskMessage(source) || (source && "turnInput" in source && source.turnInput === "follow-up")) return false;
  if (isAgentMessageSource(source)) return source.agentMessage.sender === "parent";
  return true;
}

export function activeTurn(view: SessionView): TurnRow | undefined {
  if (view.session.status === "ended") return undefined;
  const latest = view.session.latestTurnId;
  const row = latest === undefined ? undefined : view.turns[latest];
  return row !== undefined && row.status !== "settled" ? row : undefined;
}

export function conversation(view: SessionView): readonly TurnRow[] {
  const selection = view.selection;
  const start = selection === undefined ? view.session.latestTurnId : selection?.turnId;
  const turns: TurnRow[] = [];
  const seen = new Set<string>();
  let id: string | null | undefined = start;
  while (id !== undefined && id !== null && !seen.has(id)) {
    seen.add(id);
    const row: TurnRow | undefined = view.turns[id];
    if (row === undefined) break;
    turns.push(row);
    id = row.follows;
  }
  return turns.reverse();
}

export function reply(view: SessionView, turnId: string): readonly ContentPartRow[] {
  const ids = view.turns[turnId]?.reply ?? [];
  return ids.flatMap((partId) => {
    const part = view.contentParts[partId];
    return part === undefined ? [] : [part];
  });
}

export function replyText(view: SessionView, turnId: string): string | undefined {
  const text = reply(view, turnId).flatMap((part) =>
    part.kind === "text" && typeof part.value === "string" ? [part.value] : [],
  );
  return text.length === 0 ? undefined : text.join("\n");
}

export function interactionBatches(
  view: SessionView,
  options: { readonly signIns?: boolean } = {},
): readonly (readonly InteractionRow[])[] {
  const batches = new Map<number, InteractionRow[]>();
  const rows = Object.values(view.interactions).sort((a, b) => a.introducedAt - b.introducedAt);
  for (const row of rows) {
    if (row.request.kind === "sign-in" && options.signIns !== true) continue;
    const batch = batches.get(row.introducedAt);
    if (batch === undefined) batches.set(row.introducedAt, [row]);
    else batch.push(row);
  }
  return [...batches.values()];
}

export function failure(view: SessionView, turnId?: string): ErrorInfo | undefined {
  const row = turnId === undefined ? undefined : view.turns[turnId];
  if (row?.outcome === "failed") return row.error ?? { code: "TURN_FAILED", message: "The turn failed." };
  if (view.session.outcome === "failed") {
    return view.session.error ?? { code: "SESSION_FAILED", message: "The session failed." };
  }
  return undefined;
}

export function isWorking(view: SessionView, taskId: string): boolean {
  return view.session.status !== "ended" && view.tasks[taskId]?.status === "running";
}

export function tasks(
  view: SessionView,
  filter: { readonly status?: "working" | "idle" | "ended" } = {},
): readonly TaskRow[] {
  return Object.values(view.tasks).filter((row) => {
    switch (filter.status) {
      case undefined:
        return true;
      case "ended":
        return row.status === "ended";
      case "working":
        return isWorking(view, row.taskId);
      case "idle":
        return row.status === "idle";
    }
  });
}

export function openInteractions(
  view: SessionView,
  filter: { readonly kind?: string; readonly about?: InteractionSubject } = {},
): readonly InteractionRow[] {
  if (view.session.status === "ended") return [];
  return Object.values(view.interactions)
    .filter((row) => {
      if (row.status !== "open" || (filter.kind !== undefined && row.request.kind !== filter.kind)) return false;
      const about = filter.about;
      if (about === undefined) return true;
      if ("callId" in about) {
        const call = view.calls[about.callId];
        return (
          ("callId" in row.subject && row.subject.callId === about.callId) ||
          (call?.taskId !== undefined && interactionOwner(view, row).taskId === call.taskId)
        );
      }
      if ("taskId" in about) return interactionOwner(view, row).taskId === about.taskId;
      if ("turnId" in about) return interactionOwner(view, row).turnId === about.turnId;
      return sameSubject(row.subject, about);
    })
    .sort((a, b) => a.introducedAt - b.introducedAt);
}

export function answeredInteractionIds(view: SessionView): ReadonlySet<string> {
  return new Set(
    Object.values(view.responses)
      .filter((row) => row.status === "admitted")
      .map((row) => row.interactionId),
  );
}

/** Input status remains addressable by the Turn it was submitted against, even after a queued successor consumes it. */
export function turnInputs(view: SessionView, turnId: string) {
  return Object.values(view.deliveries).flatMap((delivery) => {
    const source = delivery.source;
    if (!source || !("turnInput" in source) || source.targetTurnId !== turnId) return [];
    const state =
      delivery.status === "admitted"
        ? ("accepted" as const)
        : delivery.status === "consumed" || delivery.outcome === "handled"
          ? ("delivered" as const)
          : ("not_delivered" as const);
    return [{ delivery, mode: source.turnInput, state }];
  });
}

export function queue(view: SessionView): readonly DeliveryRow[] {
  if (view.session.status === "ended") return [];
  return Object.values(view.deliveries)
    .filter((row) => row.status === "admitted")
    .sort((a, b) => a.introducedAt - b.introducedAt);
}

export function idle(view: SessionView): boolean {
  if (view.session.status === "ended") return true;
  const active = activeTurn(view);
  if (active !== undefined && waiting(view, active.turnId)?.on !== "interaction") return false;
  if (Object.values(view.contextChanges).some((row) => row.status === "running")) return false;
  if (queue(view).some(canStartTurn)) return false;
  return !Object.keys(view.tasks).some((taskId) => isWorking(view, taskId));
}

export type Waiting =
  | { readonly on: "session" }
  | { readonly on: "interaction"; readonly interactions: readonly InteractionRow[] }
  | { readonly on: "work"; readonly calls: readonly CallRow[]; readonly tasks: readonly TaskRow[] };

export function waiting(view: SessionView, turnId: string): Waiting | undefined {
  if (view.session.status === "ended") return undefined;
  const row = view.turns[turnId];
  if (row === undefined || row.status === "settled") return undefined;
  const open = openWork(view, { turnId });
  if (open.modelRuns.length > 0 || open.contextChanges.length > 0) return { on: "session" };
  const signingIn = new Set(
    open.interactions.flatMap((row) => ("responseId" in row.subject ? [row.subject.responseId] : [])),
  );
  if (open.responses.some((response) => response.status === "submitted" && !signingIn.has(response.responseId)))
    return { on: "session" };
  const decided = Math.max(
    -1,
    ...Object.values(view.modelRuns)
      .filter((modelRun) => modelRunTurn(view, modelRun.modelRunId) === turnId)
      .map((modelRun) => modelRun.introducedAt),
    ...Object.values(view.interactions)
      .filter((row) => interactionOwner(view, row).turnId === turnId || subjectTurn(view, row) === turnId)
      .map((row) => row.introducedAt),
    ...Object.values(view.responses)
      .filter((response) => response.status !== "submitted" && view.deliveries[response.deliveryId]?.turnId === turnId)
      .map((response) => response.introducedAt),
  );
  const unread = Object.values(view.deliveries).some(
    (delivery) => delivery.status === "consumed" && delivery.turnId === turnId && (delivery.consumedAt ?? -1) > decided,
  );
  if (unread) return { on: "session" };
  const interactions = Object.values(view.interactions);
  const about = (outcome: (row: InteractionRow) => boolean) =>
    new Set(interactions.flatMap((row) => (!outcome(row) ? [] : "callId" in row.subject ? [row.subject.callId] : [])));
  const asked = about((row) => row.status === "open");
  for (const callId of asked) {
    let owner = view.calls[callId]?.owner;
    while (owner !== undefined && "callId" in owner && !asked.has(owner.callId)) {
      asked.add(owner.callId);
      owner = view.calls[owner.callId]?.owner;
    }
  }
  const approved = about((row) => row.status === "settled" && row.outcome === "accepted");
  const turnCalls = Object.values(view.calls).filter(
    (entry) => entry.status !== "settled" && callTurn(view, entry) === turnId,
  );
  const calls = turnCalls.filter((entry) => entry.status === "running");
  const answered = answeredInteractionIds(view);
  const signInHolds = interactions.some(
    (row) =>
      row.status === "open" &&
      row.request.kind === "sign-in" &&
      "turnId" in row.subject &&
      row.subject.turnId === turnId &&
      !answered.has(row.interactionId),
  );
  if (
    !signInHolds &&
    calls.some(
      (entry) =>
        entry.taskId === undefined && entry.capability.name !== TASK_WAIT_TOOL_NAME && !asked.has(entry.callId),
    )
  )
    return { on: "session" };
  const pending = turnCalls.filter((entry) => entry.status === "requested" && !asked.has(entry.callId));
  if (pending.some((entry) => approved.has(entry.callId))) return { on: "session" };
  if (
    pending.some((entry) => entry.capability.kind === "control" && entry.capability.name === TASK_INTERRUPT_TOOL_NAME)
  )
    return { on: "session" };
  if (pending.length > 0 && calls.length === 0) return { on: "session" };
  const interactionsWaiting = openInteractions(view).filter(
    (entry) =>
      !answered.has(entry.interactionId) &&
      !heardBack(view, entry) &&
      !("callId" in entry.subject && view.calls[entry.subject.callId]?.status === "settled") &&
      (interactionOwner(view, entry).turnId === turnId || subjectTurn(view, entry) === turnId),
  );
  if (interactionsWaiting.length > 0) return { interactions: interactionsWaiting, on: "interaction" };
  if (calls.length > 0) {
    const taskIds = new Set(calls.flatMap((call) => call.taskId ?? []));
    if (calls.some((call) => call.capability.name === TASK_WAIT_TOOL_NAME))
      for (const task of tasks(view, { status: "working" })) taskIds.add(task.taskId);
    return {
      on: "work",
      calls,
      tasks: [...taskIds].flatMap((id) => view.tasks[id] ?? []),
    };
  }
  return { on: "session" };
}

function heardBack(view: SessionView, row: InteractionRow): boolean {
  const shown = row.request.signIn?.waitsOn;
  return shown !== undefined && view.interactions[shown]?.status === "settled";
}

export function ownApproval(view: SessionView, callId: string): InteractionRow | undefined {
  let found: InteractionRow | undefined;
  for (const row of Object.values(view.interactions)) {
    if (row.request.kind === "approval" && "callId" in row.subject && row.subject.callId === callId) found = row;
  }
  return found;
}

/**
 * Where a call stands, for a display: `requested` until the session starts it, `approval` while
 * its own approval is open, `running`, `blocked` while its work waits on an interaction, then how it
 * ended. A call interrupted or abandoned reads as `cancelled`; an outcome a newer writer adds
 * reads as `failed`.
 */
export type CallState =
  | "requested"
  | "approval"
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled";

export function callState(view: SessionView, callId: string): CallState | undefined {
  const row = view.calls[callId];
  if (row === undefined) return undefined;
  if (row.status === "settled") {
    switch (row.outcome) {
      case "completed":
      case "failed":
      case "rejected":
        return row.outcome;
      case "interrupted":
      case "abandoned":
        return "cancelled";
      default:
        return "failed";
    }
  }
  const answered = answeredInteractionIds(view);
  const waits = openInteractions(view, { about: { callId } }).filter((entry) => !answered.has(entry.interactionId));
  if (waits.length > 0) {
    const own = ownApproval(view, callId);
    return waits.some((entry) => entry === own) ? "approval" : "blocked";
  }
  return row.status === "requested" ? "requested" : "running";
}

export function callLabel(
  row: Pick<CallRow, "capability"> & Partial<Pick<CallRow, "status" | "label">>,
  preview?: { readonly label?: string },
): string {
  return (
    row.label ??
    (row.status === "settled" ? undefined : preview?.label) ??
    row.capability.label ??
    displayTitle(row.capability.name)
  );
}

/**
 * Whether readers showing activity show a call, from its capability or observation: not the runtime's task
 * controls, and not a call whose tool set `label: false`.
 */
export function showsActivity(call: Pick<Capability, "kind" | "hidden">): boolean {
  return call.kind !== "control" && call.hidden !== true;
}

export type Activity =
  | { readonly kind: "idle" }
  | { readonly kind: "thinking" }
  | { readonly kind: "calling"; readonly names: readonly string[] }
  | { readonly kind: "waiting-on-interaction"; readonly interactions: readonly InteractionRow[] }
  | { readonly kind: "waiting-on-tasks"; readonly tasks: readonly TaskRow[] }
  | { readonly kind: "compacting" };

export function activity(view: SessionView, filter: { readonly turnId?: string } = {}): Activity {
  const row = filter.turnId === undefined ? activeTurn(view) : view.turns[filter.turnId];
  const compacting = Object.values(view.contextChanges).some(
    (change) =>
      change.status === "running" &&
      change.kind === "compaction" &&
      (row === undefined || change.turnId === undefined || change.turnId === row.turnId),
  );
  if (compacting) return { kind: "compacting" };
  if (row === undefined || row.status === "settled") return { kind: "idle" };

  const waits = waiting(view, row.turnId);
  if (waits?.on === "interaction") return { interactions: waits.interactions, kind: "waiting-on-interaction" };
  if (waits?.on === "work") {
    const working = waits.tasks.filter((task) => {
      const starter = view.calls[task.startedBy.callId];
      return starter === undefined || showsActivity(starter.capability);
    });
    if (working.length > 0) return { kind: "waiting-on-tasks", tasks: working };
    const shown = waits.calls.filter((entry) => showsActivity(entry.capability));
    if (shown.length === 0 && waits.calls.length > 0) return { kind: "thinking" };
    return { kind: "calling", names: shown.map((entry) => callLabel(entry)) };
  }
  const running = Object.values(view.calls).filter(
    (entry) =>
      entry.status === "running" &&
      showsActivity(entry.capability) &&
      callTask(view, entry) === undefined &&
      callTurn(view, entry) === row.turnId,
  );
  if (running.length > 0) return { kind: "calling", names: running.map((entry) => callLabel(entry)) };
  return { kind: "thinking" };
}

export function callModelRun(view: SessionView, entry: CallRow): string | undefined {
  const owner = callOwnerRoot(view, entry);
  return owner !== undefined && "modelRunId" in owner ? owner.modelRunId : undefined;
}

function callOwnerRoot(view: SessionView, entry: CallRow): CallOwner | undefined {
  const seen = new Set<string>();
  let current: CallRow | undefined = entry;
  while (current !== undefined && !seen.has(current.callId)) {
    seen.add(current.callId);
    if (!("callId" in current.owner)) return current.owner;
    current = view.calls[current.owner.callId];
  }
  return undefined;
}

/** Authenticated requester of the Delivery that started this Turn, including delegated work. */
export function turnRequester(view: SessionView, turnId: string) {
  const cause = view.turns[turnId]?.cause;
  const delivery = cause && "deliveryId" in cause ? view.deliveries[cause.deliveryId] : undefined;
  if (delivery?.principal?.type === "user") return delivery.principal;
  if (
    delivery?.principal?.type === "agent" &&
    delivery.source &&
    "onBehalfOf" in delivery.source &&
    delivery.source.onBehalfOf?.type === "user"
  )
    return delivery.source.onBehalfOf;
  return undefined;
}

export function responderInAudience(interaction: InteractionRow, responder: DeliveryRow["principal"]): boolean {
  return Boolean(
    responder &&
    interaction.audience?.principals.some(
      (principal) =>
        principal.id === responder.id && principal.type === responder.type && principal.issuer === responder.issuer,
    ),
  );
}

export function callTurn(view: SessionView, entry: CallRow): string | undefined {
  const owner = callOwnerRoot(view, entry);
  if (owner === undefined) return undefined;
  if ("turnId" in owner) return owner.turnId;
  if (!("modelRunId" in owner)) return undefined;
  return view.modelRuns[owner.modelRunId] === undefined ? undefined : modelRunTurn(view, owner.modelRunId);
}

/** An actor belongs to the Session. Its most recent assignment holds the Turn of the dispatching Call. */
export function taskAssignmentTurn(view: SessionView, task: TaskRow): string | undefined {
  const child = Object.values(view.childSessions).find(
    (row) => "taskId" in row.owner && row.owner.taskId === task.taskId,
  );
  const call = view.calls[child?.deliveries?.at(-1)?.callId ?? task.startedBy.callId];
  return call && callTurn(view, call);
}

export function callTask(view: SessionView, entry: CallRow): string | undefined {
  return ownerOf(view, { family: "call", id: entry.callId }, "task");
}

export function modelRunTurn(view: SessionView, modelRunId: string): string | undefined {
  return ownerOf(view, { family: "modelRun", id: modelRunId }, "turn");
}

export function contentPartTurn(view: SessionView, row: ContentPartRow): string | undefined {
  return row.modelRunId === undefined ? row.turnId : modelRunTurn(view, row.modelRunId);
}

export interface OpenWork {
  readonly calls: readonly CallRow[];
  readonly modelRuns: readonly ModelRunRow[];
  readonly contextChanges: readonly ContextChangeRow[];
  readonly deliveries: readonly DeliveryRow[];
  readonly tasks: readonly TaskRow[];
  readonly interactions: readonly InteractionRow[];
  readonly responses: readonly ResponseRow[];
}

export interface InteractionOwner {
  readonly turnId?: string;
  readonly taskId?: string;
  readonly modelRunId?: string;
  readonly changeId?: string;
}

export function interactionOwner(view: SessionView, entry: InteractionRow): InteractionOwner {
  const ref: Ref = { family: "interaction", id: entry.interactionId };
  const owner: { -readonly [K in keyof InteractionOwner]: InteractionOwner[K] } = {};
  const ownerFields = {
    turn: "turnId",
    task: "taskId",
    modelRun: "modelRunId",
    contextChange: "changeId",
  } as const;
  for (const family of ["turn", "task", "modelRun", "contextChange"] as const) {
    const id = ownerOf(view, ref, family);
    if (id !== undefined) owner[ownerFields[family]] = id;
  }
  return owner;
}

export function openWork(
  view: SessionView,
  owner:
    | { readonly modelRunId: string }
    | { readonly changeId: string }
    | { readonly turnId: string }
    | { readonly taskId: string }
    | { readonly session: true },
): OpenWork {
  if (view.session.status === "ended")
    return {
      calls: [],
      contextChanges: [],
      deliveries: [],
      interactions: [],
      responses: [],
      modelRuns: [],
      tasks: [],
    };
  const ref = "session" in owner ? "session" : refOf(owner)!;
  const open = openUnder(view, ref);
  if (ref !== "session" && ref.family !== "turn" && isOpen(view, ref)) open.push(ref);
  const rows = <F extends Family>(family: F) =>
    open.flatMap((entry) => {
      const row = entry.family === family ? rowOf(view, family, entry.id) : undefined;
      return row === undefined ? [] : [row];
    });
  const answering = new Set(
    ref !== "session" && ref.family === "turn"
      ? Object.values(view.responses).flatMap((response) =>
          ownerOf(view, { family: "response", id: response.responseId }, "turn") === ref.id
            ? [response.deliveryId]
            : [],
        )
      : [],
  );
  const deliveries = [
    ...rows("delivery"),
    ...Object.values(view.deliveries).filter((row) => row.status === "admitted" && answering.has(row.deliveryId)),
    ...(ref !== "session" && ref.family === "turn"
      ? Object.values(view.deliveries).filter((row) => {
          if (row.status !== "admitted" || row.source === undefined || !("taskId" in row.source)) {
            return false;
          }
          const call = view.calls[row.source.callId];
          return call !== undefined && callTurn(view, call) === ref.id;
        })
      : []),
  ];
  return {
    calls:
      ref !== "session" && ref.family === "turn"
        ? Object.values(view.calls).filter((call) => call.status !== "settled" && callTurn(view, call) === ref.id)
        : rows("call"),
    contextChanges: rows("contextChange"),
    deliveries,
    interactions: rows("interaction"),
    responses: rows("response"),
    modelRuns: rows("modelRun"),
    tasks:
      ref !== "session" && ref.family === "turn"
        ? Object.values(view.tasks).filter(
            (task) => task.status === "running" && taskAssignmentTurn(view, task) === ref.id,
          )
        : rows("task"),
  };
}

export function subjectTurn(view: SessionView, entry: Pick<InteractionRow, "subject">): string | undefined {
  const ref = refOf(entry.subject);
  return ref && turnOf(view, ref);
}

function sameSubject(a: InteractionSubject, b: InteractionSubject): boolean {
  const [aKey, aValue] = Object.entries(a)[0] ?? [];
  const [bKey, bValue] = Object.entries(b)[0] ?? [];
  return aKey === bKey && aValue === bValue;
}

export function openingDelivery(view: SessionView, turnId: string, seen = new Set<string>()): DeliveryRow | undefined {
  if (seen.has(turnId)) throw new Error(`Runtime Turn cause cycle at ${turnId}`);
  seen.add(turnId);
  const turn = view.turns[turnId];
  if (turn === undefined) return undefined;
  if ("deliveryId" in turn.cause) return view.deliveries[turn.cause.deliveryId];
  return "turnId" in turn.cause ? openingDelivery(view, turn.cause.turnId, seen) : undefined;
}
