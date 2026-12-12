import { completeTaskAssignment, startTask, startTaskCall } from "../harness/session-machine/tasks.js";
import { admitTurnInput, selectSessionHistory } from "../harness/session-machine/transitions.js";
import type { SessionView } from "../protocol/session-projection/tables.js";

/** Host-neutral semantic commands. Physical journals may append the returned
 * Transition atomically with leases, but may not manufacture Session facts. */
export const SessionCommands = {
  admitTurnInput,
  selectHistory(view: SessionView, changeId: string, turnId: string | null) {
    return selectSessionHistory(view, { changeId, turnId });
  },
  startTask,
  startTaskCall,
  completeTaskAssignment,
} as const;
