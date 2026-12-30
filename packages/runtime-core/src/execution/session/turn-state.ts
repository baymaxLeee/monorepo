// Copyright 2026 Vercel, Inc. and contributors. Apache-2.0, see NOTICE.
// Active turn inspection from a complete journal projection (no tail scan).
import { callsForTurn, modelRunsForTurn, runningTasksForTurn } from "#kernel/projection.js";
import type { Principal } from "#protocol/session-events/envelope.js";
import {
  activeTurn,
  isTurnFollowUp,
  openingDelivery,
  openInteractions,
  subjectTurn,
} from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

type ActiveTurnWaitKind = "approval" | "question" | "sign_in" | "tasks";

export type ActiveTurnSnapshot =
  | { readonly status: "idle" }
  | {
      readonly status: "running" | "paused";
      readonly turnId: string;
      readonly caller: Principal | null;
      readonly steeredBy?: readonly Principal[];
      readonly waitingOn?: readonly ActiveTurnWaitKind[];
      readonly workingTasks?: readonly { id: string; tool: string; label: string }[];
    };

function normalizePrincipal(principal?: Principal): Principal | null {
  if (!principal || principal.type === "anonymous") return null;
  return principal.issuer === undefined
    ? { id: principal.id, type: principal.type }
    : { id: principal.id, issuer: principal.issuer, type: principal.type };
}

function principalIdentityKey(principal: Principal) {
  return JSON.stringify([principal.issuer ?? null, principal.type, principal.id]);
}

export function projectActiveTurn(view: SessionView): ActiveTurnSnapshot {
  const turn = activeTurn(view);
  if (!turn) return { status: "idle" };
  const { turnId } = turn;
  const caller = normalizePrincipal(openingDelivery(view, turnId)?.principal);
  const others = new Map<string, Principal>();
  const callerKey = caller && principalIdentityKey(caller);
  const steering: { position: number; index: number; principal?: Principal; answer: boolean }[] = [];
  for (const row of Object.values(view.deliveries)) {
    if (
      row.turnId === turnId &&
      row.consumedAt !== undefined &&
      row.parts?.length &&
      isTurnFollowUp(row.source, turnId)
    ) {
      steering.push({ position: row.consumedAt, index: row.consumedIndex!, principal: row.principal, answer: false });
    }
  }
  for (const response of Object.values(view.responses)) {
    if (response.outcome !== "applied" || response.closedAt === undefined) continue;
    const interaction = view.interactions[response.interactionId];
    if (interaction?.request.kind !== "question" || subjectTurn(view, interaction) !== turnId) continue;
    steering.push({
      position: response.closedAt,
      index: response.closedIndex!,
      principal: view.deliveries[response.deliveryId]?.principal,
      answer: true,
    });
  }
  for (const entry of steering.sort((a, b) => a.position - b.position || a.index - b.index)) {
    const principal = normalizePrincipal(entry.principal);
    if (!principal) continue;
    const key = principalIdentityKey(principal);
    if (entry.answer && (!caller || key === callerKey)) continue;
    if (key === callerKey) others.clear();
    else others.set(key, principal);
  }

  const waits = new Set<ActiveTurnWaitKind>();
  for (const entry of openInteractions(view)) {
    if (subjectTurn(view, entry) !== turnId) continue;
    const { kind } = entry.request;
    waits.add(kind === "question" ? "question" : kind === "sign-in" ? "sign_in" : "approval");
  }
  const workingTasks = runningTasksForTurn(view, turnId).map((task) => ({
    id: task.taskId,
    tool: view.calls[task.startedBy.callId]!.capability.name,
    label: task.name,
  }));
  const paused =
    waits.size > 0 ||
    (workingTasks.length > 0 &&
      !modelRunsForTurn(view, turnId).some((run) => run.status !== "settled") &&
      !callsForTurn(view, turnId).some((call) => call.status !== "settled" && !call.taskId));
  if (workingTasks.length) waits.add("tasks");
  const order: ActiveTurnWaitKind[] = ["approval", "question", "sign_in", "tasks"];
  return {
    status: paused ? "paused" : "running",
    turnId,
    caller,
    ...(others.size && { steeredBy: [...others.values()] }),
    ...(waits.size && { waitingOn: order.filter((kind) => waits.has(kind)) }),
    ...(workingTasks.length && { workingTasks }),
  };
}
