import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import {
  activeSessionStepSettingsIds,
  parseSessionStepSettings,
  publishSessionStepSettings,
  serializeSessionStepSettings,
  trackSessionStepSettings,
  type SessionStepSettings,
} from "./session-step-settings.js";

function settings(revision: bigint): SessionStepSettings {
  return {
    sessionId: randomUUID(),
    revision,
    providerId: "provider",
    model: "model",
    reasoningEffort: "medium",
    approvalPolicy: "on-request",
    permissionProfile: ":workspace",
  };
}

test("active step settings use a synchronous versioned in-memory snapshot", () => {
  const initial = settings(1n);
  const tracker = trackSessionStepSettings(initial);
  const observed: SessionStepSettings[] = [];
  tracker.subscribe(() => {
    throw new Error("closed stream");
  });
  const unsubscribe = tracker.subscribe((next) => observed.push(next));
  try {
    assert.equal(tracker.snapshot(), initial);
    assert.ok(activeSessionStepSettingsIds().includes(initial.sessionId));

    const next = { ...initial, revision: 2n, model: "next-model", reasoningEffort: "high" as const };
    publishSessionStepSettings(next);
    assert.equal(tracker.snapshot(), next);
    assert.deepEqual(observed, [next]);

    publishSessionStepSettings({ ...initial, model: "stale-model" });
    assert.equal(tracker.snapshot(), next);
    publishSessionStepSettings({ ...next, revision: 3n });
    assert.equal(tracker.snapshot().revision, 3n);
    assert.deepEqual(observed, [next], "revision-only updates do not create duplicate UI notifications");
    unsubscribe();
    publishSessionStepSettings({ ...next, revision: 4n, reasoningEffort: "max" });
    assert.deepEqual(observed, [next]);
  } finally {
    tracker.close();
  }
  assert.ok(!activeSessionStepSettingsIds().includes(initial.sessionId));
});

test("step settings notification payload preserves its monotonic revision", () => {
  const initial = settings(9n);
  assert.deepEqual(parseSessionStepSettings(serializeSessionStepSettings(initial)), initial);
  assert.throws(() => parseSessionStepSettings('{"sessionId":"invalid"}'), /invalid/);
});
