import assert from "node:assert/strict";
import test from "node:test";

import { RuntimeTurnAttemptOwnershipConflictError } from "@repo/agent-runtime";

import { reconcileOrphanedRuns } from "./lease.js";

const interrupted = {
  state: "interrupted" as const,
  token: { sessionId: "session", runId: "turn", attemptEpoch: 3n },
  settlement: {
    status: "failed" as const,
    error: { code: "RECOVERY_BOUNDARY_MISSING", message: "missing boundary" },
  },
};

test("orphan reconciliation terminalizes recovery refusal before releasing physical resources", async () => {
  const order: string[] = [];
  await reconcileOrphanedRuns(async () => undefined, {
    async list() {
      return [{ id: "turn", sessionId: "session" }];
    },
    async claim() {
      return interrupted;
    },
    async settleInterrupted(recovery) {
      assert.deepEqual(recovery, interrupted);
      order.push("kernel-terminal");
    },
    async markReleasing(input) {
      assert.deepEqual(input, [{ sessionId: "session", turnId: "turn" }]);
      order.push("mark-releasing");
    },
    async reconcileSandboxes() {
      order.push("reconcile-sandboxes");
    },
  });
  assert.deepEqual(order, ["kernel-terminal", "mark-releasing", "reconcile-sandboxes"]);
});

test("a replacement attempt fences stale recovery refusal without blocking physical cleanup", async () => {
  const order: string[] = [];
  await reconcileOrphanedRuns(async () => undefined, {
    async list() {
      return [{ id: "turn", sessionId: "session" }];
    },
    async claim() {
      return interrupted;
    },
    async settleInterrupted() {
      order.push("fenced-terminal");
      throw new RuntimeTurnAttemptOwnershipConflictError(
        "session",
        { turnId: "turn", attemptEpoch: 3 },
        "interrupted-terminalization",
      );
    },
    async markReleasing() {
      order.push("mark-releasing");
    },
    async reconcileSandboxes() {
      order.push("reconcile-sandboxes");
    },
  });
  assert.deepEqual(order, ["fenced-terminal", "mark-releasing", "reconcile-sandboxes"]);
});
