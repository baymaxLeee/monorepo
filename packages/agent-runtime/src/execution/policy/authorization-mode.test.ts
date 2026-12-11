import assert from "node:assert/strict";
import test from "node:test";

import {
  compileAuthorizationMode,
  permissionProfileForAuthorizationMode,
  permissionProfileIdForAuthorizationMode,
} from "./authorization-mode.js";
import { compilePermissionProfile } from "./permissions.js";

test("the three product modes are the only authorization source of truth", () => {
  const ask = compileAuthorizationMode("ask-for-approval");
  const risk = compileAuthorizationMode("risk-based-approval");
  const full = compileAuthorizationMode("full-access");

  assert.deepEqual(ask, { approvalPolicy: "on-request", approvalsReviewer: "user", profileId: ":workspace" });
  assert.deepEqual(risk, { approvalPolicy: "on-request", approvalsReviewer: "auto_review", profileId: ":workspace" });
  assert.deepEqual(full, { approvalPolicy: "never", approvalsReviewer: "user", profileId: ":danger-full-access" });

  assert.equal(permissionProfileIdForAuthorizationMode("ask-for-approval"), ":workspace");
  assert.equal(permissionProfileIdForAuthorizationMode("risk-based-approval"), ":workspace");
  assert.equal(permissionProfileIdForAuthorizationMode("full-access"), ":danger-full-access");
  assert.deepEqual(
    permissionProfileForAuthorizationMode(
      "full-access",
      compilePermissionProfile(":workspace", { workspaceRoots: ["/workspace"] }).profile,
    ),
    { type: "disabled" },
  );
});
