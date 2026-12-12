import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import {
  activeModelRunSettingsTargets,
  parseModelRunSettings,
  publishModelRunSettings,
  serializeModelRunSettings,
  trackModelRunSettings,
  type ModelRunSettings,
} from "./model-run-settings.js";

function settings(revision: bigint): ModelRunSettings {
  return {
    sessionId: randomUUID(),
    turnId: randomUUID(),
    attemptEpoch: 3n,
    revision,
    providerId: "provider",
    model: "model",
    reasoningEffort: "medium",
    authorizationMode: "ask-for-approval",
  };
}

test("active ModelRun settings target one exact physical Turn attempt", () => {
  const initial = settings(1n);
  const tracker = trackModelRunSettings(initial);
  const observed: ModelRunSettings[] = [];
  tracker.subscribe((next) => observed.push(next));
  try {
    const next = { ...initial, revision: 2n, model: "next-model", reasoningEffort: "high" as const };
    publishModelRunSettings(next);
    publishModelRunSettings({ ...next, revision: 3n, attemptEpoch: 4n, model: "replacement-task" });
    publishModelRunSettings({ ...next, revision: 4n, turnId: randomUUID(), model: "other-turn" });
    assert.equal(tracker.snapshot(), next);
    assert.deepEqual(observed, [next]);
    assert.deepEqual(activeModelRunSettingsTargets(), [next]);
  } finally {
    tracker.close();
  }
  assert.deepEqual(activeModelRunSettingsTargets(), []);
});

test("reconnect publishes the latest revision even after switching away and back", () => {
  const first = settings(1n);
  const tracker = trackModelRunSettings(first);
  const observed: bigint[] = [];
  tracker.subscribe(({ revision }) => observed.push(revision));
  try {
    publishModelRunSettings({ ...first, revision: 3n });
    publishModelRunSettings({ ...first, revision: 2n, model: "intermediate" });
    assert.deepEqual(observed, [3n]);
  } finally {
    tracker.close();
  }
});

test("ModelRun settings payload preserves attempt identity and revision", () => {
  const initial = settings(9n);
  assert.deepEqual(parseModelRunSettings(serializeModelRunSettings(initial)), initial);
  assert.throws(() => parseModelRunSettings('{"unexpected":"invalid"}'), /invalid/);
});
