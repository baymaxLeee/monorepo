import assert from "node:assert/strict";
import test from "node:test";

import { fileToolAccesses } from "./file-access.js";
import type { PermissionProfile } from "./permissions.js";

const policy = {
  workspaceRoot: "/",
  workingDirectory: "/workspace",
  immutableWriteRoots: ["/runtime-control"],
};

const managed: PermissionProfile = {
  type: "managed",
  fileSystem: { type: "restricted", entries: [{ path: "/workspace", access: "write" }] },
  network: { type: "managed", endpoints: [] },
};

test("managed file tools preserve host control paths", () => {
  assert.throws(
    () => fileToolAccesses("write_file", { path: "/runtime-control/state", content: "changed" }, policy, managed),
    /file mutations cannot target a host-protected path/u,
  );
});

test("disabled file tools have the same filesystem authority as the current user", () => {
  assert.deepEqual(
    fileToolAccesses("write_file", { path: "/runtime-control/state", content: "changed" }, policy, {
      type: "disabled",
    }),
    [{ path: "/runtime-control/state", access: "write" }],
  );
});
