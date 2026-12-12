import { FACT_CATALOG, isFactType, isTerminalType } from "#protocol/session-events/catalog.js";
import type { Fact } from "#protocol/session-events/facts.js";
import { copyView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { subjectTurn, turnRequester } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { type Family, isOpen, openUnder, type Ref, refOf, rowOf, scopeOf } from "#protocol/session-projection/tree.js";

import type { Commit } from "../types.js";
import { commitOf } from "./commit.js";

const TREE_FAMILY: Partial<Record<string, Family>> = {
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

const ENDS_WITH: Record<
  Exclude<Family, "childSession" | "contentPart" | "permission" | "approval">,
  { cut: string; superseded: string }
> = {
  attempt: { cut: "interrupted", superseded: "interrupted" },
  call: { cut: "interrupted", superseded: "abandoned" },
  contextChange: { cut: "interrupted", superseded: "interrupted" },
  delivery: { cut: "handled", superseded: "handled" },
  effect: { cut: "unknown", superseded: "unknown" },
  interaction: { cut: "interrupted", superseded: "abandoned" },
  response: { cut: "withdrawn", superseded: "abandoned" },
  modelRun: { cut: "interrupted", superseded: "abandoned" },
  task: { cut: "cancelled", superseded: "cancelled" },
  turn: { cut: "cancelled", superseded: "cancelled" },
};

export function cascade(view: SessionView, events: readonly Fact[]): Fact[] {
  if (!events.some((event) => isFactType(event.type))) return [...events];
  const scratch = copyView(view);
  const out: Fact[] = [];
  const apply = (event: Fact) => {
    if (event.type === "interaction.opened" && event.data.audience === undefined) {
      const turnId = subjectTurn(scratch, event.data);
      const requester = turnId && turnRequester(scratch, turnId);
      event = { ...event, data: { ...event.data, audience: { principals: requester ? [requester] : [] } } };
    }
    foldReceivedEvent(scratch, { ...event, meta: { endOfLine: false } });
    out.push(stamped(scratch, event));
  };
  const explicit = new Set(
    events.flatMap((event) => {
      const ref = endedBy(view, event, false);
      return ref === undefined || ref === "session" ? [] : [`${ref.family}:${ref.id}`];
    }),
  );
  const cascaded = (refs: readonly Ref[]) => refs.filter((ref) => !explicit.has(`${ref.family}:${ref.id}`));
  for (const event of events) {
    const owner = endedBy(scratch, event);
    if (owner === undefined) {
      apply(event);
      continue;
    }
    const { outcome, reason } = event.data as {
      readonly outcome?: string;
      readonly reason?: string;
    };
    const why = { reason: reasonFor(owner, outcome, reason), superseded: outcome === "abandoned" };
    const probe = copyView(scratch);
    foldReceivedEvent(probe, { ...event, meta: { endOfLine: false } });
    const under = cascaded(openUnder(probe, owner));
    const after = (ref: Ref) => ref.family === "delivery" && owner !== "session";
    for (const ref of under.filter((entry) => !after(entry))) apply(closing(scratch, ref, why, owner === "session"));
    apply(event);
    for (const ref of under.filter(after)) apply(closing(scratch, ref, why, false));
  }
  return out;
}

function stamped(view: SessionView, event: Fact): Fact {
  if (!isFactType(event.type)) return event;
  const descriptor = FACT_CATALOG[event.type];
  const data = event.data as Readonly<Record<string, unknown>>;
  const family = TREE_FAMILY[descriptor.family];
  const id = data[descriptor.idField];
  const about =
    family !== undefined && typeof id === "string" && rowOf(view, family, id) !== undefined
      ? { family, id }
      : refOf(data.owner as Readonly<Record<string, string>> | undefined);
  if (about === undefined) return event;
  const scope = scopeOf(view, about);
  return Object.keys(scope).length === 0 ? event : ({ ...event, scope } as Fact);
}

export function closeUnder(view: SessionView, owner: Ref, reason: string): Fact[] {
  const scratch = copyView(view);
  return openUnder(scratch, owner).map((ref) => {
    const fact = closing(scratch, ref, { reason, superseded: false }, false);
    foldReceivedEvent(scratch, { ...fact, meta: { endOfLine: false } });
    return fact;
  });
}

export function supersede(view: SessionView, which: (ref: Ref) => boolean, reason: string): Commit {
  const scratch = copyView(view);
  const facts: Fact[] = [];
  for (const ref of openUnder(scratch, "session")) {
    if (!isOpen(scratch, ref) || !which(ref)) continue;
    const fact = closing(scratch, ref, { reason, superseded: true }, false);
    foldReceivedEvent(scratch, { ...fact, meta: { endOfLine: false } });
    facts.push(fact);
  }
  return commitOf(facts);
}

function reasonFor(owner: Ref | "session", outcome?: string, reason?: string): string {
  if (owner === "session") return "session-ended";
  switch (owner.family) {
    case "turn":
      return outcome === "completed" ? "turn-ended" : `turn-${outcome}`;
    case "modelRun":
      return outcome === "abandoned" ? "model-call-retried" : "steered";
    case "task":
      return reason ?? "task-ended";
    case "interaction":
      return reason ?? `interaction-${outcome ?? "ended"}`;
    case "contextChange":
      return "context-change-failed";
    default:
      return `${owner.family}-${outcome ?? "ended"}`;
  }
}

function endedBy(view: SessionView, event: Fact, onlyOpen = true): Ref | "session" | undefined {
  if (!isFactType(event.type) || !isTerminalType(event.type)) return undefined;
  if (event.type === "session.ended") return "session";
  const descriptor = FACT_CATALOG[event.type];
  const family = TREE_FAMILY[descriptor.family];
  const id = (event.data as Readonly<Record<string, unknown>>)[descriptor.idField];
  if (family === undefined || typeof id !== "string") return undefined;
  const ref = { family, id };
  return !onlyOpen || isOpen(view, ref) ? ref : undefined;
}

function closing(
  view: SessionView,
  ref: Ref,
  why: { readonly reason: string; readonly superseded: boolean },
  sessionEnded: boolean,
): Fact {
  const { reason, superseded } = why;
  const ends = ENDS_WITH[ref.family as keyof typeof ENDS_WITH];
  const outcome = superseded ? ends.superseded : ends.cut;
  const scope = scopeOf(view, ref);
  switch (ref.family) {
    case "interaction":
      return {
        data: { interactionId: ref.id, outcome, reason },
        scope,
        type: "interaction.settled",
      } as Fact;
    case "attempt":
      return {
        data: {
          attemptId: ref.id,
          error: { code: "EXECUTION_INTERRUPTED", message: reason },
          outcome,
        },
        scope,
        type: "attempt.settled",
      } as Fact;
    case "effect":
      return {
        data: {
          effectId: ref.id,
          error: { code: "EFFECT_OUTCOME_UNKNOWN", message: reason },
          outcome,
        },
        scope,
        type: "effect.settled",
      } as Fact;
    case "response":
      return {
        data: { outcome, reason, responseId: ref.id },
        type: "response.settled",
      } as Fact;
    case "call":
      return {
        data: { callId: ref.id, modelOutput: { type: "error-text", value: reason }, outcome, reason },
        scope,
        type: "call.settled",
      } as Fact;
    case "modelRun":
      return { data: { outcome, modelRunId: ref.id }, scope, type: "model.settled" } as Fact;
    case "task":
      return {
        data: { outcome, reason, taskId: ref.id },
        scope,
        type: "task.ended",
      } as Fact;
    case "contextChange":
      return {
        data: {
          changeId: ref.id,
          kind: rowOf(view, "contextChange", ref.id)!.kind,
          outcome,
        },
        scope,
        type: "context.settled",
      } as Fact;
    case "delivery": {
      const turnId = rowOf(view, "delivery", ref.id)?.turnId;
      return (
        sessionEnded || turnId === undefined
          ? { data: { deliveryId: ref.id, outcome: "failed", reason }, type: "delivery.settled" }
          : { data: { deliveryId: ref.id, outcome, turnId }, type: "delivery.settled" }
      ) as Fact;
    }
    default: {
      const reply = rowOf(view, "turn", ref.id)?.reply;
      return {
        data: {
          outcome,
          ...(reply !== undefined && reply.length > 0 && { reply }),
          turnId: ref.id,
        },
        scope,
        type: "turn.settled",
      } as Fact;
    }
  }
}
