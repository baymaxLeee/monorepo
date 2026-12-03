// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import type { SessionEvent } from "#protocol/session-event.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import { activeTurn } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

export interface SessionProjection {
  readonly view: SessionView;
  readonly counters: { readonly modelRuns: number; readonly contextChanges: number };
  readonly outputStarted?: string;
  readonly usageWindow?: {
    readonly interactionId: string;
    readonly index: number;
    readonly start: Usage;
  };
}

export function initialSessionProjection(): SessionProjection {
  return { counters: { contextChanges: 0, modelRuns: 0 }, view: emptySessionView() };
}

export function foldSession<S extends SessionProjection>(state: S, events: readonly SessionEvent[]): S {
  const settled = new Set<string>();
  for (const event of events) {
    switch (event.type) {
      case "model.requested":
        state = {
          ...state,
          counters: { ...state.counters, modelRuns: state.counters.modelRuns + 1 },
        };
        break;
      case "context.started":
        state = {
          ...state,
          counters: { ...state.counters, contextChanges: state.counters.contextChanges + 1 },
        };
        break;
      case "interaction.settled": {
        const row = state.view.interactions[event.data.interactionId];
        if (
          row?.request.kind !== "budget" ||
          row.origin !== undefined ||
          !("turnId" in row.subject) ||
          row.outcome !== "accepted" ||
          event.data.outcome !== "accepted" ||
          row.closedAt !== state.view.position - 1 ||
          settled.has(row.interactionId)
        )
          break;
        settled.add(row.interactionId);
        state = {
          ...state,
          usageWindow: {
            interactionId: row.interactionId,
            index: (state.usageWindow?.index ?? 0) + 1,
            start: state.view.usage.total,
          },
        };
        break;
      }
      case "content.delta":
        if (event.data.kind === "text" && event.data.delta.length > 0)
          state = markOutputStarted(state, event.scope?.modelRunId);
        break;
      case "content.completed": {
        const { kind, modelRunId, value } = event.data;
        if (kind === "result" || (kind === "text" && typeof value === "string" && value.length > 0))
          state = markOutputStarted(state, modelRunId);
        break;
      }
    }
  }
  return state;
}

function markOutputStarted<S extends SessionProjection>(state: S, modelRunId: string | undefined): S {
  const turnId = modelRunId === undefined ? activeTurnIdOf(state) : modelRunTurnId(state, modelRunId);
  return turnId === undefined || state.outputStarted === turnId ? state : { ...state, outputStarted: turnId };
}

export function activeTurnIdOf(state: SessionProjection): string | undefined {
  return activeTurn(state.view)?.turnId;
}

export function latestTurnIdOf(state: SessionProjection): string | undefined {
  return state.view.session.latestTurnId;
}

export function modelRunTurnId(state: SessionProjection, modelRunId: string): string | undefined {
  const owner = state.view.modelRuns[modelRunId]?.owner;
  return owner !== undefined && "turnId" in owner ? owner.turnId : undefined;
}

export function nextModelRunId(state: SessionProjection): string {
  return `model_run_${String(state.counters.modelRuns)}`;
}

export function nextContextChangeId(state: SessionProjection): string {
  return `context_change_${String(state.counters.contextChanges)}`;
}

export function openModelRunOf(state: SessionProjection, turnId: string): string | undefined {
  let found: { readonly modelRunId: string; readonly ordinal: number } | undefined;
  for (const modelRun of Object.values(state.view.modelRuns)) {
    if (modelRun.status === "settled" || !("turnId" in modelRun.owner) || modelRun.owner.turnId !== turnId) continue;
    const ordinal = modelRun.ordinal ?? 0;
    if (found === undefined || ordinal >= found.ordinal) found = { modelRunId: modelRun.modelRunId, ordinal };
  }
  return found?.modelRunId;
}

function turnSequence(turnId: string): number | undefined {
  const match = /^turn_(\d+)$/.exec(turnId);
  return match === null ? undefined : Number(match[1]);
}

export function turnCoordinates(state: SessionProjection): {
  readonly sequence: number;
  readonly modelRunOrdinal: number;
  readonly turnId: string;
} {
  const turnId = activeTurnIdOf(state);
  if (turnId !== undefined) return turnCoordinatesOf(state, turnId);
  const sequence = state.view.session.turnCount;
  return { modelRunOrdinal: 0, sequence, turnId: `turn_${sequence}` };
}

export function turnCoordinatesOf(
  state: SessionProjection,
  turnId: string,
): { readonly sequence: number; readonly modelRunOrdinal: number; readonly turnId: string } {
  const modelRunCount = state.view.turns[turnId]?.modelRunCount ?? 0;
  const { latestTurnId, turnCount } = state.view.session;
  const latest = turnId === latestTurnId ? Math.max(0, turnCount - 1) : undefined;
  return {
    sequence: latest ?? turnSequence(turnId) ?? Math.max(0, turnCount - 1),
    modelRunOrdinal: Math.max(0, modelRunCount - 1),
    turnId,
  };
}
