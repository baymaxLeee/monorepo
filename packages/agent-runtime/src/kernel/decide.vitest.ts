import { expect, it } from "vitest";

import { decideNext, type KernelSnapshot } from "#kernel/decide.js";

const idle: KernelSnapshot = {
  pendingInput: false,
  hasApprovedCall: false,
  awaitsProvider: false,
  blocked: false,
  budgetBlocked: false,
  hasLocalWork: false,
  canReceiveMail: false,
};
it.each([
  [{}, "model"],
  [{ canReceiveMail: true }, "receive"],
  [{ pendingInput: true, canReceiveMail: true, blocked: true }, "steer"],
  [{ pendingInput: true, budgetBlocked: true, blocked: true }, "park"],
  [{ blocked: true, hasApprovedCall: true, hasLocalWork: true }, "park"],
  [{ pendingInput: true, blocked: true, hasApprovedCall: true, hasLocalWork: true }, "withdraw"],
  [{ pendingInput: true, blocked: true, awaitsProvider: true }, "withdraw"],
  [{ pendingInput: true, hasApprovedCall: true, hasLocalWork: true }, "execute"],
  [{ pendingInput: true, canReceiveMail: true, awaitsProvider: true }, "model"],
  [{ canReceiveMail: true, hasLocalWork: true }, "execute"],
] as const)("resolves %o to %s", (facts, decision) => {
  expect(decideNext({ ...idle, ...facts })).toBe(decision);
});
