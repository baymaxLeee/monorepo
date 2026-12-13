import { expect, it } from "vitest";

import { decideAfterModel, type AfterModelDecisionInput } from "#kernel/after-model.js";

const end: AfterModelDecisionInput = {
  finishReason: "stop",
  hasQueuedTurnInput: false,
  lastResponseRoleIsTool: false,
  outcomeEndsResponse: false,
  hasRunningTasks: false,
};
it.each([
  [{}, "settle_turn"],
  [{ hasQueuedTurnInput: true, hasRunningTasks: true }, "continue"],
  [{ lastResponseRoleIsTool: true }, "continue"],
  [{ outcomeEndsResponse: true }, "continue"],
  [{ finishReason: "length", hasRunningTasks: true }, "hold_tasks"],
  [{ finishReason: "length" }, "retry_length"],
] as const)("resolves model outcome %o to %s", (facts, decision) => {
  expect(decideAfterModel({ ...end, ...facts })).toBe(decision);
});
