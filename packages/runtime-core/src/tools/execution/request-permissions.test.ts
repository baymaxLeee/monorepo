import assert from "node:assert/strict";
import test from "node:test";

import { requestPermissionsArgs } from "./request-permissions.js";

test("request_permissions publishes exact file authority and rejects broad network grants", () => {
  assert.deepEqual(
    requestPermissionsArgs.parse({
      permissions: { file_system: { read: ["/workspace/input.txt"], write: ["/workspace/output.txt"] } },
      reason: "Read the input and write the requested output.",
    }),
    {
      permissions: { file_system: { read: ["/workspace/input.txt"], write: ["/workspace/output.txt"] } },
      reason: "Read the input and write the requested output.",
    },
  );
  assert.throws(
    () => requestPermissionsArgs.parse({ permissions: { network: { enabled: true } } }),
    /unrecognized key|file_system/iu,
  );
});
