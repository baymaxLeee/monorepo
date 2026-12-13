import { callTurn, taskAssignmentTurn } from "../protocol/session-projection/selectors.js";
import type { CallRow, ModelRunRow, SessionView, TaskRow } from "../protocol/session-projection/tables.js";

export function callsForTurn(view: Readonly<SessionView>, turnId: string): CallRow[] {
  return Object.values(view.calls)
    .filter((call) => callTurn(view, call) === turnId)
    .sort((left, right) => left.ordinal - right.ordinal || left.introducedAt - right.introducedAt);
}

export function modelRunsForTurn(view: Readonly<SessionView>, turnId: string): ModelRunRow[] {
  return Object.values(view.modelRuns)
    .filter((run) => "turnId" in run.owner && run.owner.turnId === turnId)
    .sort((left, right) => (left.ordinal ?? left.introducedAt) - (right.ordinal ?? right.introducedAt));
}

export function runningTasksForTurn(view: Readonly<SessionView>, turnId: string): TaskRow[] {
  return Object.values(view.tasks)
    .filter((task) => {
      if (task.status !== "running") return false;
      return taskAssignmentTurn(view, task) === turnId;
    })
    .sort((left, right) => left.introducedAt - right.introducedAt);
}

/** A provider result is indexed by its original call across SDK steps. */
export function pendingProviderCallIds(view: SessionView, turnId: string): ReadonlySet<string> {
  const pending = new Set<string>();
  for (const call of Object.values(view.calls)) {
    if (call.executionOwner === "provider" && call.status !== "settled" && callTurn(view, call) === turnId) {
      pending.add(call.callId);
    }
  }
  return pending;
}
