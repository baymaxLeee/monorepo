import type { Family as FactFamily } from "#protocol/session-events/catalog.js";
import { isObject } from "#protocol/session-events/json.js";
import type {
  AttemptRow,
  ApprovalGrantRow,
  CallRow,
  ContextChangeRow,
  ChildSessionRow,
  DeliveryRow,
  EffectRow,
  InteractionRow,
  ContentPartRow,
  PermissionGrantRow,
  ResponseRow,
  ModelRunRow,
  SessionView,
  TaskRow,
  TurnRow,
} from "#protocol/session-projection/tables.js";

export type Family =
  | "turn"
  | "modelRun"
  | "contextChange"
  | "call"
  | "attempt"
  | "effect"
  | "permission"
  | "approval"
  | "task"
  | "interaction"
  | "response"
  | "delivery"
  | "childSession"
  | "contentPart";

export const TREE_FAMILY: Readonly<Record<FactFamily, Family | undefined>> = {
  session: undefined,
  usage: undefined,
  approval: "approval",
  child: "childSession",
  attempt: "attempt",
  call: "call",
  content: "contentPart",
  context: "contextChange",
  delivery: "delivery",
  effect: "effect",
  interaction: "interaction",
  model: "modelRun",
  permission: "permission",
  response: "response",
  task: "task",
  turn: "turn",
};

export interface Ref {
  readonly family: Family;
  readonly id: string;
}

interface Rows {
  readonly turn: TurnRow;
  readonly modelRun: ModelRunRow;
  readonly contextChange: ContextChangeRow;
  readonly call: CallRow;
  readonly attempt: AttemptRow;
  readonly effect: EffectRow;
  readonly permission: PermissionGrantRow;
  readonly approval: ApprovalGrantRow;
  readonly task: TaskRow;
  readonly interaction: InteractionRow;
  readonly response: ResponseRow;
  readonly delivery: DeliveryRow;
  readonly childSession: ChildSessionRow;
  readonly contentPart: ContentPartRow;
}

const TABLES = {
  attempt: "attempts",
  call: "calls",
  contextChange: "contextChanges",
  childSession: "childSessions",
  delivery: "deliveries",
  effect: "effects",
  interaction: "interactions",
  contentPart: "contentParts",
  permission: "permissionGrants",
  approval: "approvalGrants",
  response: "responses",
  modelRun: "modelRuns",
  task: "tasks",
  turn: "turns",
} as const satisfies Record<Family, keyof SessionView>;

const CLOSABLE = [
  "effect",
  "attempt",
  "interaction",
  "response",
  "call",
  "modelRun",
  "task",
  "contextChange",
  "delivery",
  "turn",
] as const satisfies readonly Family[];

export function isClosable(family: Family): boolean {
  return CLOSABLE.some((candidate) => candidate === family);
}

export function rowOf<F extends Family>(view: SessionView, family: F, id: string): Rows[F] | undefined {
  return (view[TABLES[family]] as Readonly<Record<string, Rows[F]>>)[id];
}

export function refOf(keyed: Readonly<Record<string, string>> | undefined): Ref | undefined {
  if (!isObject(keyed)) return undefined;
  if ("turnId" in keyed) return { family: "turn", id: keyed.turnId! };
  if ("modelRunId" in keyed) return { family: "modelRun", id: keyed.modelRunId! };
  if ("changeId" in keyed) return { family: "contextChange", id: keyed.changeId! };
  if ("callId" in keyed) return { family: "call", id: keyed.callId! };
  if ("taskId" in keyed) return { family: "task", id: keyed.taskId! };
  if ("responseId" in keyed) return { family: "response", id: keyed.responseId! };
  if ("interactionId" in keyed) return { family: "interaction", id: keyed.interactionId! };
  return undefined;
}

export function parentOf(view: SessionView, ref: Ref): Ref | undefined {
  switch (ref.family) {
    case "modelRun":
      return refOf(rowOf(view, "modelRun", ref.id)?.owner);
    case "contextChange": {
      const turnId = rowOf(view, "contextChange", ref.id)?.turnId;
      return turnId === undefined ? undefined : { family: "turn", id: turnId };
    }
    case "call": {
      const row = rowOf(view, "call", ref.id);
      if (row === undefined) return undefined;
      if (row.taskId !== undefined) return { family: "task", id: row.taskId };
      const madeBy = refOf(row.owner);
      if (madeBy?.family !== "modelRun") return madeBy;
      const modelRun = rowOf(view, "modelRun", madeBy.id);
      return modelRun?.status === "settled" && modelRun.outcome === "completed" ? refOf(modelRun.owner) : madeBy;
    }
    case "attempt": {
      const callId = rowOf(view, "attempt", ref.id)?.callId;
      return callId === undefined ? undefined : { family: "call", id: callId };
    }
    case "effect": {
      const attemptId = rowOf(view, "effect", ref.id)?.attemptId;
      return attemptId === undefined ? undefined : { family: "attempt", id: attemptId };
    }
    case "permission": {
      const callId = rowOf(view, "permission", ref.id)?.sourceCallId;
      return callId === undefined ? undefined : { family: "call", id: callId };
    }
    case "approval": {
      const interactionId = rowOf(view, "approval", ref.id)?.sourceInteractionId;
      return interactionId === undefined ? undefined : { family: "interaction", id: interactionId };
    }
    case "interaction":
      return refOf(rowOf(view, "interaction", ref.id)?.subject);
    case "response": {
      const interactionId = rowOf(view, "response", ref.id)?.interactionId;
      return interactionId === undefined ? undefined : { family: "interaction", id: interactionId };
    }
    case "delivery": {
      const row = rowOf(view, "delivery", ref.id);
      return row?.status === "consumed" && row.turnId !== undefined ? { family: "turn", id: row.turnId } : undefined;
    }
    case "childSession":
      return refOf(rowOf(view, "childSession", ref.id)?.owner);
    case "contentPart": {
      const row = rowOf(view, "contentPart", ref.id);
      if (row?.modelRunId !== undefined) return { family: "modelRun", id: row.modelRunId };
      return row?.turnId === undefined ? undefined : { family: "turn", id: row.turnId };
    }
    case "task":
    case "turn":
      return undefined;
  }
}

export function ancestors(view: SessionView, ref: Ref): Ref[] {
  const found: Ref[] = [];
  const seen = new Set([`${ref.family}:${ref.id}`]);
  let current = parentOf(view, ref);
  while (current !== undefined && !seen.has(`${current.family}:${current.id}`)) {
    seen.add(`${current.family}:${current.id}`);
    found.push(current);
    current = parentOf(view, current);
  }
  return found;
}

export function ownerOf(view: SessionView, ref: Ref, family: Family): string | undefined {
  if (ref.family === family) return ref.id;
  return ancestors(view, ref).find((owner) => owner.family === family)?.id;
}

export function isOpen(view: SessionView, ref: Ref): boolean {
  const row = rowOf(view, ref.family, ref.id) as { readonly status?: string } | undefined;
  return row?.status !== undefined && row.status !== "settled" && row.status !== "ended";
}

export function* openRefs(view: SessionView): Generator<Ref> {
  for (const family of CLOSABLE) {
    const table = view[TABLES[family]];
    for (const id in table) {
      const row = table[id]!;
      if (row.status !== "settled" && row.status !== "ended") yield { family, id };
    }
  }
}

export function openUnder(
  view: SessionView,
  owner: Ref | "session",
  candidates: Iterable<Ref> = openRefs(view),
): Ref[] {
  const found: { readonly ref: Ref; readonly depth: number; readonly at: number }[] = [];
  for (const ref of candidates) {
    const above = ancestors(view, ref);
    if (owner !== "session" && !above.some((a) => a.family === owner.family && a.id === owner.id)) continue;
    found.push({ at: rowOf(view, ref.family, ref.id)!.introducedAt, depth: above.length, ref });
  }
  return found.sort((a, b) => b.depth - a.depth || b.at - a.at).map((entry) => entry.ref);
}

export function scopeOf(
  view: SessionView,
  ref: Ref,
): { turnId?: string; taskId?: string; modelRunId?: string; changeId?: string } {
  const scope: { turnId?: string; taskId?: string; modelRunId?: string; changeId?: string } = {};
  for (const owner of [ref, ...ancestors(view, ref)]) {
    if (owner.family === "turn") scope.turnId ??= owner.id;
    else if (owner.family === "task") scope.taskId ??= owner.id;
    else if (owner.family === "modelRun") scope.modelRunId ??= owner.id;
    else if (owner.family === "contextChange") scope.changeId ??= owner.id;
  }
  const madeBy = ref.family === "call" ? refOf(rowOf(view, "call", ref.id)?.owner) : undefined;
  if (madeBy !== undefined) {
    if (madeBy.family === "modelRun") scope.modelRunId ??= madeBy.id;
    scope.turnId ??= ownerOf(view, madeBy, "turn");
    if (scope.turnId === undefined) delete scope.turnId;
  }
  return scope;
}

export function turnOf(view: SessionView, ref: Ref): string | undefined {
  const scope = scopeOf(view, ref);
  if (scope.turnId !== undefined || scope.taskId === undefined) return scope.turnId;
  const startedBy = rowOf(view, "task", scope.taskId)?.startedBy.callId;
  return startedBy === undefined ? undefined : scopeOf(view, { family: "call", id: startedBy }).turnId;
}
