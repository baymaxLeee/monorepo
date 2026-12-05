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

test("claimed recovery finalizes the old workspace before refreshing its boundary and starting the Kernel", async () => {
  const order: string[] = [];
  const claimed = {
    state: "claimed" as const,
    token: { sessionId: "session", runId: "turn", attemptEpoch: 4n },
    boundary: {
      runId: "turn",
      attemptEpoch: 4n,
      stepIndex: -1,
      sessionId: "session",
      historyRevision: 1,
      settingsRevision: 1n,
      historyDigest: "history",
      instructionDigest: "instructions",
      toolCatalogDigest: "tools",
      workspaceDigest: "before-finalization",
      compactorVersion: "version",
      remoteBinding: null,
      snapshot: {
        schemaVersion: 1 as const,
        execution: {
          operation: "delivery" as const,
          reasoningEffort: "medium",
          authorizationMode: "ask-for-approval" as const,
          pluginActivations: [],
          contextSourceDigest: "context",
          skills: [],
          activeSkillName: null,
          instructions: null,
          providerBinding: { id: "provider", model: "model", supportsImageInput: true },
        },
      },
    },
    modelRunSettings: {
      sessionId: "session",
      turnId: "turn",
      attemptEpoch: 4n,
      revision: 1n,
      providerId: "provider",
      model: "model",
      reasoningEffort: "medium" as const,
      authorizationMode: "ask-for-approval" as const,
    },
  };
  await reconcileOrphanedRuns(
    async (recovery) => {
      order.push("recover");
      assert.equal(recovery.boundary.workspaceDigest, "after-finalization");
    },
    {
      async list() {
        return [{ id: "turn", sessionId: "session" }];
      },
      async claim() {
        order.push("claim");
        return claimed;
      },
      async settleInterrupted() {
        assert.fail("claimed recovery must not terminalize");
      },
      async markReleasing() {
        assert.fail("claimed recovery keeps its replacement owner");
      },
      async reconcileSandboxes() {
        order.push("reconcile-sandboxes");
      },
      async prepareClaimed(recovery) {
        order.push("refresh-boundary");
        return { ...recovery, boundary: { ...recovery.boundary, workspaceDigest: "after-finalization" } };
      },
    },
  );
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.deepEqual(order, ["claim", "reconcile-sandboxes", "refresh-boundary", "recover"]);
});
