import { runLoop, type SessionProgramStep, type TurnProgramOutcome } from "../../harness/agent-loop.js";
import type { RuntimeTurnAttemptOwnership } from "../../hosts/fenced/storage.js";
import { driveKernel, type SessionAction } from "../core/kernel-host.js";
import type { StoredRuntimeSession } from "./session.js";
import { publishedState } from "./state-cursor.js";
import type { SessionHostPorts } from "./turn-step-types.js";
import { TurnStep } from "./turn-step.js";

/** SessionExecution owns one Turn. runLoop coordinates generation,
 * tool and steering boundaries with one dispatch per published prefix. */
export class SessionExecution {
  private readonly step: TurnStep;
  constructor(
    private readonly session: StoredRuntimeSession,
    private readonly owner: RuntimeTurnAttemptOwnership,
    private readonly host: SessionHostPorts,
  ) {
    this.step = new TurnStep(session, owner, host);
  }

  async next(signal?: AbortSignal): Promise<SessionProgramStep> {
    const projection = await publishedState(this.session, this.host, signal);
    const turn = projection.view.turns[this.owner.turnId];
    if (!turn) throw new Error("The physical owner has no logical Turn");
    if (turn.status === "settled") {
      const turnId = turn.turnId;
      const action: SessionAction =
        turn.outcome === "completed"
          ? { type: "complete-turn", turnId }
          : turn.outcome === "cancelled"
            ? { type: "cancel-turn", turnId, reason: turn.error?.message ?? "cancelled" }
            : { type: "fail-turn", turnId, error: turn.error ?? { code: "TURN_FAILED", message: "Turn failed" } };
      return { type: "progressed", action };
    }
    const action = driveKernel(projection.view);
    return this.step.run({
      action,
      signal,
      view: projection.view,
      currentSettingsRevision: projection.currentSettingsRevision,
    });
  }

  runTurnSteps(signal?: AbortSignal): Promise<TurnProgramOutcome> {
    return runLoop((signal) => this.next(signal), signal);
  }
}
