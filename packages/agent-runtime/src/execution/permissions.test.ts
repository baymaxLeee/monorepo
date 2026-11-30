import assert from "node:assert/strict";
import test from "node:test";

import {
  applyAdditionalPermissions,
  compilePermissionProfile,
  permissionProfileHasDeniedReads,
  type PermissionProfile,
} from "./permissions.js";

test("built-in permission profiles compile to runtime enforcement variants", () => {
  const readOnly = compilePermissionProfile(":read-only", { workspaceRoot: "/workspace" });
  const workspace = compilePermissionProfile(":workspace", { workspaceRoot: "/workspace" });
  const danger = compilePermissionProfile(":danger-full-access", { workspaceRoot: "/workspace" });

  assert.equal(readOnly.profile.type, "managed");
  assert.equal(workspace.profile.type, "managed");
  assert.equal(danger.profile.type, "disabled");
  if (workspace.profile.type !== "managed" || workspace.profile.fileSystem.type !== "restricted") {
    throw new Error("workspace profile must be managed and restricted");
  }
  assert.deepEqual(workspace.profile.fileSystem.entries, [
    { path: "/", access: "read" },
    { path: "/workspace", access: "write" },
  ]);
  assert.deepEqual(workspace.profile.network, { type: "restricted", allowedTargets: [] });
});

test("additional permissions never weaken an existing denied read", () => {
  const profile: PermissionProfile = {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace", access: "write" },
        { path: "/workspace/secrets", access: "deny" },
      ],
    },
    network: { type: "restricted", allowedTargets: [] },
  };

  assert.equal(permissionProfileHasDeniedReads(profile), true);
  const expanded = applyAdditionalPermissions(profile, {
    file_system: { write: ["/workspace/secrets"] },
    network: { targets: [{ host: "API.EXAMPLE.COM.", port: 443, protocol: "https" }] },
  });
  assert.equal(permissionProfileHasDeniedReads(expanded), true);
  assert.deepEqual(expanded, {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace", access: "write" },
        { path: "/workspace/secrets", access: "deny" },
      ],
    },
    network: {
      type: "restricted",
      allowedTargets: [{ host: "api.example.com", port: 443, protocol: "https" }],
    },
  });
});

test("network additions survive an already-unrestricted filesystem", () => {
  const expanded = applyAdditionalPermissions(
    {
      type: "managed",
      fileSystem: { type: "unrestricted" },
      network: { type: "restricted", allowedTargets: [] },
    },
    {
      file_system: { write: ["/workspace"] },
      network: { targets: [{ host: "api.example.com", port: 8443, protocol: "https" }] },
    },
  );

  assert.deepEqual(expanded, {
    type: "managed",
    fileSystem: { type: "unrestricted" },
    network: {
      type: "restricted",
      allowedTargets: [{ host: "api.example.com", port: 8443, protocol: "https" }],
    },
  });
});

test("additional permissions are redundant when sandbox enforcement is disabled", () => {
  assert.deepEqual(
    applyAdditionalPermissions(
      { type: "disabled" },
      {
        file_system: { write: ["/tmp/generated"] },
        network: { targets: [{ host: "api.example.com", port: 443, protocol: "https" }] },
      },
    ),
    { type: "disabled" },
  );
});

test("permission profiles normalize conflicts and reject invalid authorities", () => {
  const profile = compilePermissionProfile("custom", {
    workspaceRoot: "/workspace",
    profiles: {
      custom: {
        type: "managed",
        fileSystem: {
          type: "restricted",
          entries: [
            { path: "/workspace/secret", access: "read" },
            { path: "/workspace", access: "write" },
            { path: "/workspace/secret", access: "deny" },
          ],
        },
        network: {
          type: "restricted",
          allowedTargets: [
            { host: "API.EXAMPLE.COM.", port: 443, protocol: "https" },
            { host: "api.example.com", port: 443, protocol: "https" },
          ],
        },
      },
    },
  }).profile;
  assert.deepEqual(profile, {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/workspace", access: "write" },
        { path: "/workspace/secret", access: "deny" },
      ],
    },
    network: {
      type: "restricted",
      allowedTargets: [{ host: "api.example.com", port: 443, protocol: "https" }],
    },
  });
  assert.throws(
    () =>
      compilePermissionProfile("invalid", {
        workspaceRoot: "/workspace",
        profiles: {
          invalid: {
            type: "managed",
            fileSystem: { type: "restricted", entries: [{ path: "relative", access: "read" }] },
            network: { type: "restricted", allowedTargets: [] },
          },
        },
      }),
    /permission path must be absolute/,
  );
});
