import assert from "node:assert/strict";
import test from "node:test";

import { internalAuthMiddleware } from "./worker-auth.js";

function context(caller: string, token: string) {
  return {
    req: {
      header: (name: string) =>
        ({
          "X-Auth-Workspace-ID": "w",
          "X-Auth-Tenant-ID": "t",
          "X-Auth-User-ID": "u",
          "X-Caller-Service": caller,
          "X-Internal-Token": token,
        })[name],
    },
    set() {},
  } as never;
}

test("tools authenticate the caller and require a workspace", async () => {
  const authenticate = internalAuthMiddleware(async () =>
    assert.fail("a gateway request does not use a runtime grant"),
  );
  let called = false;
  await authenticate(context("gateway", "dev-gateway-internal-token"), async () => {
    called = true;
  });
  assert.equal(called, true);
  await assert.rejects(authenticate(context("chat", "dev-gateway-internal-token"), async () => {}));
});
