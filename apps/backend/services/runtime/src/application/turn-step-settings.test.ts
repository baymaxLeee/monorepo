import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import {
  activeTurnStepSettingsTargets,
  parseTurnStepSettings,
  publishTurnStepSettings,
  serializeTurnStepSettings,
  trackTurnStepSettings,
  type TurnStepSettings,
} from "./turn-step-settings.js";

function settings(revision: bigint): TurnStepSettings {
  return {
    threadId: randomUUID(),
    turnId: randomUUID(),
    attemptEpoch: 3n,
    revision,
    providerId: "provider",
    model: "model",
    reasoningEffort: "medium",
    authorizationMode: "ask-for-approval",
  };
}

test("active step settings target one exact physical Turn attempt", () => {
  const initial = settings(1n);
  const tracker = trackTurnStepSettings(initial);
  const observed: TurnStepSettings[] = [];
  tracker.subscribe((next) => observed.push(next));
  try {
    const next = { ...initial, revision: 2n, model: "next-model", reasoningEffort: "high" as const };
    publishTurnStepSettings(next);
    publishTurnStepSettings({ ...next, revision: 3n, attemptEpoch: 4n, model: "replacement-task" });
    publishTurnStepSettings({ ...next, revision: 4n, turnId: randomUUID(), model: "other-turn" });
    assert.equal(tracker.snapshot(), next);
    assert.deepEqual(observed, [next]);
    assert.ok(activeTurnStepSettingsTargets().includes(`${initial.turnId}:3`));
  } finally {
    tracker.close();
  }
  assert.ok(!activeTurnStepSettingsTargets().includes(`${initial.turnId}:3`));
});

test("turn step settings payload preserves task identity and revision", () => {
  const initial = settings(9n);
  assert.deepEqual(parseTurnStepSettings(serializeTurnStepSettings(initial)), initial);
  assert.throws(() => parseTurnStepSettings('{"threadId":"invalid"}'), /invalid/);
});
