import assert from "node:assert/strict";
import test from "node:test";

import { internalAuthMiddleware as createAuth } from "./worker-auth.js";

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
  const internalAuthMiddleware = createAuth({ gateway: "dev-gateway-internal-token" }, async () =>
    assert.fail("unexpected grant"),
  );
  let called = false;
  await internalAuthMiddleware(context("gateway", "dev-gateway-internal-token"), async () => {
    called = true;
  });
  assert.equal(called, true);
  await assert.rejects(internalAuthMiddleware(context("chat", "dev-gateway-internal-token"), async () => {}));
});
