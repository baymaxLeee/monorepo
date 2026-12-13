import type { Usage } from "#protocol/session-events/envelope.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { addTokenUsage } from "../shared/token-usage-math.js";

export function turnUsage(view: SessionView, turnId: string): Usage | undefined {
  let total: Usage | undefined;
  for (const run of Object.values(view.modelRuns)) {
    if (run.usage === undefined) continue;
    const { owner } = run;
    const turn = "turnId" in owner ? owner.turnId : view.contextChanges[owner.changeId]?.turnId;
    if (turn === turnId) total = addTokenUsage(total, run.usage);
  }
  return total;
}
