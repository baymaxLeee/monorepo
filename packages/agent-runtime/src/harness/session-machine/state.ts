// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { activeTurn, waiting } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

export interface ModelRunCoordinates {
  readonly sequence: number;
  readonly modelRunOrdinal: number;
  readonly turnId: string;
}

export type RuntimeWait =
  | { readonly on: "interaction"; readonly interactionIds: readonly string[] }
  | {
      readonly on: "work";
      readonly callIds: readonly string[];
      readonly taskIds: readonly string[];
    };

export interface SessionMachineState {
  readonly sessionStatus: SessionView["session"]["status"];
  readonly turnId?: string;
  readonly modelRunId?: string;
  readonly wait?: RuntimeWait;
}

export function readSessionState(view: SessionView): SessionMachineState {
  const turn = activeTurn(view);
  if (turn === undefined) return { sessionStatus: view.session.status };
  const modelRun = Object.values(view.modelRuns)
    .filter(
      (candidate) =>
        candidate.status !== "settled" && "turnId" in candidate.owner && candidate.owner.turnId === turn.turnId,
    )
    .sort((left, right) => left.introducedAt - right.introducedAt)
    .at(-1);
  const blocked = waiting(view, turn.turnId);
  const wait: RuntimeWait | undefined =
    blocked?.on === "interaction"
      ? {
          on: "interaction",
          interactionIds: blocked.interactions.map((interaction) => interaction.interactionId),
        }
      : blocked?.on === "work"
        ? {
            on: "work",
            callIds: blocked.calls.map((call) => call.callId),
            taskIds: blocked.tasks.map((task) => task.taskId),
          }
        : undefined;
  return {
    sessionStatus: view.session.status,
    turnId: turn.turnId,
    ...(modelRun === undefined ? {} : { modelRunId: modelRun.modelRunId }),
    ...(wait === undefined ? {} : { wait }),
  };
}
