import assert from "node:assert/strict";
import test from "node:test";

import { compileAuthorizationMode, permissionProfileIdForAuthorizationMode } from "./authorization-mode.js";

test("the three product modes are the only authorization source of truth", () => {
  const ask = compileAuthorizationMode("ask-for-approval");
  const risk = compileAuthorizationMode("risk-based-approval");
  const full = compileAuthorizationMode("full-access");

  assert.equal(ask.review("external-side-effect"), "prompt-user");
  assert.equal(risk.review("external-side-effect"), "review");
  assert.equal(risk.review("dangerous-command", { humanOnly: true }), "prompt-user");
  assert.equal(full.review("dangerous-command", { humanOnly: true }), "allow");
  assert.equal(full.review("external-side-effect"), "allow");

  assert.equal(permissionProfileIdForAuthorizationMode("ask-for-approval"), ":workspace");
  assert.equal(permissionProfileIdForAuthorizationMode("risk-based-approval"), ":workspace");
  assert.equal(permissionProfileIdForAuthorizationMode("full-access"), ":danger-full-access");
});
