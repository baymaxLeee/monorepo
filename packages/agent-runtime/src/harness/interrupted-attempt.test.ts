import assert from "node:assert/strict";
import test from "node:test";

import { MAX_TURN_INTERRUPTIONS, SessionRecovery } from "./interrupted-attempt.js";

test("recovery enforces the three-interruption bound from durable attempt evidence", () => {
  const boundary = { step: 1 };
  for (let interruptedAttempts = 0; interruptedAttempts < MAX_TURN_INTERRUPTIONS; interruptedAttempts++) {
    assert.deepEqual(
      SessionRecovery.classify({
        boundary,
        interruptedAttempts,
        previousError: null,
        status: "running",
        turnId: "turn-1",
      }),
      { state: "resume", boundary },
    );
  }

  assert.deepEqual(
    SessionRecovery.classify({
      boundary,
      interruptedAttempts: MAX_TURN_INTERRUPTIONS,
      previousError: null,
      status: "running",
      turnId: "turn-1",
    }),
    {
      state: "interrupted",
      settlement: {
        status: "failed",
        error: {
          code: "STEP_INTERRUPTED",
          message: "This turn was interrupted too many times to continue.",
        },
      },
    },
  );
});
