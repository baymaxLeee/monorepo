import type { SessionView } from "../protocol/session-projection/tables.js";
import { completeTaskAssignment, startTask, startTaskCall } from "./machine/tasks.js";
import { admitAndReceive, admitTurnInput, selectSessionHistory } from "./machine/transitions.js";

/** Host-neutral semantic commands. Physical journals may append the returned
 * Transition atomically with leases, but may not manufacture Session facts. */
export const SessionCommands = {
  admitTurn: admitAndReceive,
  admitTurnInput,
  selectHistory(view: SessionView, changeId: string, turnId: string | null) {
    return selectSessionHistory(view, { changeId, turnId });
  },
  startTask,
  startTaskCall,
  completeTaskAssignment,
} as const;
