import type { SessionView } from "../protocol/session-projection/tables.js";
import { transition } from "./machine/commit.js";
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
  replaceHistoryAndAdmitTurn(
    view: SessionView,
    input: {
      readonly changeId: string;
      readonly selectedTurnId: string | null;
      readonly admission: Parameters<typeof admitAndReceive>[1];
    },
  ) {
    const selected = selectSessionHistory(view, { changeId: input.changeId, turnId: input.selectedTurnId });
    const admitted = admitAndReceive(view, {
      ...input.admission,
      follows: input.admission.follows === undefined ? input.selectedTurnId : input.admission.follows,
    });
    if ("replayOf" in admitted) return admitted;
    return transition([...selected.events, ...admitted.events]);
  },
  startTask,
  startTaskCall,
  completeTaskAssignment,
} as const;
