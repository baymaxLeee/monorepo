import assert from "node:assert/strict";
import test from "node:test";

import type { PermissionProfile } from "../execution/policy/permissions.js";
import { SandboxManager } from "./manager.js";

const linux = new SandboxManager("linux-seccomp", "/tmp");
const command = { env: {}, cwd: "/remote/work", command: ["/bin/sh", "-c", "true"] };
const full: PermissionProfile = { type: "disabled" };
const restricted: PermissionProfile = {
  type: "managed",
  fileSystem: { type: "restricted", entries: [{ path: "/", access: "read" }] },
  network: { type: "managed", endpoints: [] },
};

test("select_initial follows permission restrictions, network enforcement and executor capability", () => {
  assert.equal(linux.selectInitial(full, "auto", false), "none");
  assert.equal(linux.selectInitial(full, "auto", true), "linux-seccomp");
  assert.equal(linux.selectInitial(restricted, "auto", false), "linux-seccomp");
  assert.equal(linux.selectInitial(full, "require", false), "linux-seccomp");
  assert.equal(linux.selectInitial(restricted, "forbid", false), "none");
  const publicRoot: PermissionProfile = {
    type: "managed",
    fileSystem: { type: "restricted", entries: [{ path: "/", access: "write" }] },
    network: { type: "public" },
  };
  assert.equal(linux.selectInitial(publicRoot, "auto", false), "none");
  if (publicRoot.fileSystem.type === "restricted")
    publicRoot.fileSystem.entries.push({ path: "/control", access: "read" });
  assert.equal(linux.selectInitial(publicRoot, "auto", false), "linux-seccomp");
});

test("filesystem helper receives a platform sandbox and no network route even under full access", () => {
  for (const backend of ["linux-seccomp", "macos-seatbelt"] as const) {
    const manager = new SandboxManager(backend, "/tmp");
    assert.deepEqual(manager.transform(full, { ...command, operation: "file-system-helper" }).sandbox, {
      type: backend,
      fileSystem: { type: "unrestricted" },
      network: null,
    });
    assert.throws(
      () => manager.transform(full, { ...command, operation: "file-system-helper", enforceManagedNetwork: true }),
      /network/,
    );
    assert.deepEqual(manager.transform(full, { ...command, operation: "command" }).sandbox, { type: "none" });
  }
  assert.throws(
    () => new SandboxManager("none", "/tmp").transform(restricted, { ...command, operation: "command" }),
    /unavailable/,
  );
  assert.throws(
    () => linux.transform({ type: "external", network: { type: "public" } }, { ...command, operation: "command" }),
    /external/,
  );
});

test("transform preserves remote cwd and literal argv and rejects invalid process input", () => {
  const input = {
    env: { REF: "before" },
    operation: "command" as const,
    cwd: "/remote/work",
    command: ["tool", "a b", "$HOME", ""],
  };
  const launch = linux.transform(full, input);
  input.command[1] = "changed";
  input.env.REF = "changed";
  assert.deepEqual(launch, {
    command: ["tool", "a b", "$HOME", ""],
    cwd: "/remote/work",
    env: { REF: "before" },
    sandbox: { type: "none" },
  });
  assert.throws(() => linux.transform(full, { ...input, command: [] }), /argv/);
  assert.throws(() => linux.transform(full, { ...input, cwd: "relative" }), /working directory/);
});
