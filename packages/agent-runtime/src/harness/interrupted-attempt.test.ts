import assert from "node:assert/strict";
import test from "node:test";

import { MAX_TURN_INTERRUPTIONS, SessionRecovery } from "./interrupted-attempt.js";

const attempt = {
  sessionId: "session",
  turnId: "turn-1",
  attemptEpoch: 1,
  settingsRevision: 1,
  historyRevision: 3,
  boundary: null,
  previousError: null,
  status: "running",
  admission: {
    execution: {
      operation: "delivery",
      pluginActivations: [],
      contextSourceDigest: "digest",
      activeSkillName: null,
      instructions: null,
      providerBinding: { id: "provider", model: "model", supportsImageInput: false },
    },
  },
} as const;

test("recovery enforces the three-interruption bound from durable attempt evidence", () => {
  const boundary = {
    sessionId: "session",
    turnId: "turn-1",
    attemptEpoch: 1,
    settingsRevision: 1,
    historyRevision: 3,
    provisional: true,
    modelRunId: null,
    snapshot: attempt.admission,
  };
  for (let interruptedAttempts = 0; interruptedAttempts < MAX_TURN_INTERRUPTIONS; interruptedAttempts++) {
    assert.deepEqual(SessionRecovery.classify({ ...attempt, interruptedAttempts }), { state: "resume", boundary });
  }

  assert.deepEqual(SessionRecovery.classify({ ...attempt, interruptedAttempts: MAX_TURN_INTERRUPTIONS }), {
    state: "interrupted",
    settlement: {
      status: "failed",
      error: {
        code: "STEP_INTERRUPTED",
        message: "This turn was interrupted too many times to continue.",
      },
    },
  });
});

test("an admission snapshot cannot replace an inconsistent committed recovery boundary", () => {
  const boundary = {
    ...attempt,
    modelRunId: "sample",
    snapshot: attempt.admission,
    workspaceDigest: "w",
    historyDigest: "h",
    instructionDigest: "i",
    toolCatalogDigest: "c",
    compactorVersion: "v",
    remoteBinding: null,
  };
  for (const mismatch of [{ sessionId: "other" }, { turnId: "other" }, { attemptEpoch: 2 }, { historyRevision: 4 }]) {
    for (const status of ["running", "waiting"]) {
      const input = { ...attempt, status, boundary: { ...boundary, ...mismatch }, interruptedAttempts: 0 };
      assert.deepEqual(SessionRecovery.classify(input), {
        state: "interrupted",
        settlement: {
          status: "failed",
          error: {
            code: "RECOVERY_BOUNDARY_MISMATCH",
            message: "Recovery boundary does not belong to this Turn prefix",
          },
        },
      });
    }
    assert.deepEqual(
      SessionRecovery.classify({
        ...attempt,
        boundary: { ...boundary, ...mismatch },
        status: "cancelling",
        interruptedAttempts: 0,
      }),
      {
        state: "interrupted",
        settlement: { status: "cancelled", reason: "user-cancelled-during-recovery" },
      },
    );
  }
});
