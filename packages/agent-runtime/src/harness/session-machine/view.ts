// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import {
  activeTurnIdOf,
  initialSessionProjection,
  openModelRunOf,
  turnCoordinates,
  type SessionProjection,
} from "#protocol/session-projection.js";
import type { SessionView as ProjectedSessionView } from "#protocol/session-projection/tables.js";

import { readSessionState, type ModelRunCoordinates, type RuntimeWait } from "./state.js";

export type { ModelRunCoordinates, RuntimeWait } from "./state.js";

export interface TurnPosition extends ModelRunCoordinates {
  readonly sessionStarted: boolean;
  readonly assistantOutputStarted?: boolean;
  readonly modelRunId?: string;
}

export function turnPosition(projection: SessionProjection): TurnPosition {
  const coordinates = turnCoordinates(projection);
  const turnId = activeTurnIdOf(projection);
  return {
    ...coordinates,
    sessionStarted: projection.view.session.status !== "new",
    ...(turnId !== undefined && projection.outputStarted === turnId ? { assistantOutputStarted: true as const } : {}),
    ...(turnId === undefined
      ? {}
      : openModelRunOf(projection, turnId) === undefined
        ? {}
        : { modelRunId: openModelRunOf(projection, turnId) }),
  };
}

export function activeTurnId(position: Pick<TurnPosition, "sequence" | "turnId">): string {
  return position.turnId === "" ? `turn_${String(position.sequence)}` : position.turnId;
}

export function isBetweenTurns(projection: SessionProjection): boolean {
  return activeTurnIdOf(projection) === undefined;
}

export function runtimeWait(view: ProjectedSessionView): RuntimeWait | undefined {
  return readSessionState(view).wait;
}

export { initialSessionProjection };
