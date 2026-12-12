import assert from "node:assert/strict";
import test from "node:test";

import { RuntimeTurnAttemptOwnershipConflictError } from "@repo/agent-runtime";

import type { ToolCatalog } from "../tools/catalog.js";
import { wakeSessionTurn } from "./run.js";

const interrupted = {
  state: "interrupted" as const,
  token: { sessionId: "session", runId: "turn", attemptEpoch: 3n },
  settlement: {
    status: "failed" as const,
    error: { code: "RECOVERY_BOUNDARY_MISSING", message: "missing boundary" },
  },
};

for (const fenced of [false, true])
  test("recovery refusal closes the owner without starting another actor, fenced=" + fenced, async () => {
    const order: string[] = [];
    await wakeSessionTurn("turn", {} as ToolCatalog, {
      async claim() {
        return interrupted;
      },
      async settleInterrupted(recovery) {
        assert.deepEqual(recovery, interrupted);
        order.push("terminal");
        if (fenced)
          throw new RuntimeTurnAttemptOwnershipConflictError(
            "session",
            { turnId: "turn", attemptEpoch: 3 },
            "interrupted-terminalization",
          );
      },
      async prepare() {
        assert.fail("refusal must not prepare a replacement");
      },
      async resume() {
        assert.fail("refusal must not rerun the kernel");
      },
    });
    assert.deepEqual(order, ["terminal"]);
  });
