import { withdrawStaleApprovals } from "../harness/hitl/approvals.js";
import { checkedCommit } from "../harness/session-machine/lines.js";
import { completeTaskAssignment, startTask, startTaskCall } from "../harness/session-machine/tasks.js";
import { admitTurnInput, selectSessionHistory } from "../harness/session-machine/transitions.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import type { AuthorizationMode } from "./policy/authorization-mode.js";

/** Host-neutral semantic commands. Physical journals may append the returned
 * Transition atomically with leases, but may not manufacture Session facts. */
export const SessionCommands = {
  admitTurnInput,
  /** Append under the same Session lock and transaction as the new settings. */
  authorizationChange(view: SessionView, mode: AuthorizationMode, at: string) {
    const change = withdrawStaleApprovals(view, mode);
    return change ? checkedCommit(view, change, { at, commitId: `authorization-change:${view.position}` }) : undefined;
  },
  selectHistory(view: SessionView, changeId: string, turnId: string | null) {
    return selectSessionHistory(view, { changeId, turnId });
  },
  startTask,
  startTaskCall,
  completeTaskAssignment,
} as const;
