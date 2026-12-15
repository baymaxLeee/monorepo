import assert from "node:assert/strict";
import test from "node:test";

import { ATTACHMENT_ROOT, isValidWorkspacePath, workspaceFilename } from "./workspace-paths.js";

test("filenames normalize before use while stored paths must already be canonical", () => {
  assert.equal(workspaceFilename("cafe\u0301.md"), "café.md");
  assert.equal(isValidWorkspacePath(ATTACHMENT_ROOT + "cafe\u0301.md"), false);
  assert.equal(isValidWorkspacePath(ATTACHMENT_ROOT + "café.md"), true);
});

test("file names and each workspace component must fit the UTF-8 byte limit", () => {
  const name = "界".repeat(85);
  assert.equal(workspaceFilename(name), name);
  assert.equal(workspaceFilename(name + "a"), null);
  assert.equal(isValidWorkspacePath("/workspace/" + name + "/" + name), true);
  assert.equal(isValidWorkspacePath("/workspace/" + name + "a/file"), false);
});

test("invalid filenames and paths are rejected without synthesizing a replacement", () => {
  for (const name of ["", ".", "..", "one/two", "one\\two", "one\ntwo", "a\u0000b", "\u007f"]) {
    assert.equal(workspaceFilename(name), null);
  }
  for (const path of [
    "file",
    "/file",
    "/workspace",
    "/workspace/",
    "/workspace//file",
    "/workspace/../file",
    "/workspace/./file",
    "/workspace/a\\b",
    "/workspace/\u0000",
    "/workspace-backup/file",
  ]) {
    assert.equal(isValidWorkspacePath(path), false);
  }
});
