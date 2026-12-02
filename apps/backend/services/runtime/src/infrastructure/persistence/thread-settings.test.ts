import assert from "node:assert/strict";
import test from "node:test";

import { mergeThreadSettings, sameThreadSettings, type ThreadSettingsSnapshot } from "./thread-settings.js";

const admitted: ThreadSettingsSnapshot = {
  revision: 1n,
  providerId: "provider-a",
  model: "model-a",
  reasoningEffort: "low",
  authorizationMode: "ask-for-approval",
};

test("sparse settings updates preserve independent active and future snapshots", () => {
  const future = {
    ...mergeThreadSettings(admitted, { providerId: "provider-b", model: "model-b" }),
    revision: 2n,
  };
  const active = {
    ...mergeThreadSettings(admitted, {
      providerId: "provider-c",
      model: "model-c",
      reasoningEffort: "high",
    }),
    revision: 3n,
  };

  assert.equal(future.providerId, "provider-b");
  assert.equal(future.model, "model-b");
  assert.equal(future.reasoningEffort, "low");
  assert.equal(active.providerId, "provider-c");
  assert.equal(active.model, "model-c");
  assert.equal(active.reasoningEffort, "high");
  assert.equal(active.authorizationMode, "ask-for-approval");
});

test("no-op settings patches do not require a new revision", () => {
  assert.equal(sameThreadSettings(admitted, mergeThreadSettings(admitted, {})), true);
  assert.equal(
    sameThreadSettings(admitted, mergeThreadSettings(admitted, { authorizationMode: "full-access" })),
    false,
  );
});
