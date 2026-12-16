import assert from "node:assert/strict";
import test from "node:test";

import {
  applyAdditionalPermissions,
  compilePermissionProfile,
  permissionProfileHasDeniedReads,
  reviewPermissionProfile,
  type PermissionProfile,
} from "./permissions.js";

test("built-in permission profiles compile to runtime enforcement variants", () => {
  const readOnly = compilePermissionProfile(":read-only", { workspaceRoots: ["/workspace"] });
  const workspace = compilePermissionProfile(":workspace", { workspaceRoots: ["/workspace"] });
  const danger = compilePermissionProfile(":danger-full-access", { workspaceRoots: ["/workspace"] });

  assert.equal(readOnly.profile.type, "managed");
  assert.equal(workspace.profile.type, "managed");
  assert.deepEqual(danger.profile, { type: "disabled" });
  if (workspace.profile.type !== "managed" || workspace.profile.fileSystem.type !== "restricted") {
    throw new Error("workspace profile must be managed and restricted");
  }
  assert.deepEqual(workspace.profile.fileSystem.entries, [
    { path: "/", access: "read" },
    { path: "/workspace", access: "write" },
    ...[".git", ".agents", ".aws"].map((name) => ({ path: `/workspace/${name}`, access: "read" })),
    { path: ":tmpdir", access: "write" },
  ]);
  assert.deepEqual(workspace.profile.network, { type: "managed", endpoints: [] });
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
    network: { type: "managed", endpoints: [] },
  };

  assert.equal(permissionProfileHasDeniedReads(profile), true);
  const expanded = applyAdditionalPermissions(profile, {
    file_system: { write: ["/workspace/secrets"] },
    network: {
      endpoints: [{ environmentId: "test", host: "API.Example.com.", port: 443, protocol: "https" }],
    },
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
      type: "managed",
      endpoints: [{ environmentId: "test", host: "api.example.com", port: 443, protocol: "https" }],
    },
  });
});

test("network additions survive an already-unrestricted filesystem", () => {
  const expanded = applyAdditionalPermissions(
    {
      type: "managed",
      fileSystem: { type: "unrestricted" },
      network: { type: "managed", endpoints: [] },
    },
    {
      file_system: { write: ["/workspace"] },
      network: {
        endpoints: [{ environmentId: "test", host: "api.example.com", port: 443, protocol: "https" }],
      },
    },
  );

  assert.deepEqual(expanded, {
    type: "managed",
    fileSystem: { type: "unrestricted" },
    network: {
      type: "managed",
      endpoints: [{ environmentId: "test", host: "api.example.com", port: 443, protocol: "https" }],
    },
  });
});

test("additional permissions are redundant when sandbox enforcement is disabled", () => {
  assert.deepEqual(
    applyAdditionalPermissions(
      { type: "disabled" },
      {
        file_system: { write: ["/tmp/generated"] },
        network: {
          endpoints: [{ environmentId: "test", host: "api.example.com", port: 443, protocol: "https" }],
        },
      },
    ),
    { type: "disabled" },
  );
});

test("permission profiles normalize filesystem conflicts and reject invalid paths", () => {
  const profile = compilePermissionProfile("custom", {
    workspaceRoots: ["/workspace"],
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
        network: { type: "managed", endpoints: [] },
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
    network: { type: "managed", endpoints: [] },
  });
  assert.throws(
    () =>
      compilePermissionProfile("invalid", {
        workspaceRoots: ["/workspace"],
        profiles: {
          invalid: {
            type: "managed",
            fileSystem: { type: "restricted", entries: [{ path: "relative", access: "read" }] },
            network: { type: "managed", endpoints: [] },
          },
        },
      }),
    /permission path must be absolute/,
  );
});

test("inspection cannot widen restricted reads or inherit extra authority", () => {
  const parent: PermissionProfile = {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/project", access: "write" },
        { path: "/project/private", access: "deny" },
      ],
    },
    network: { type: "public" },
  };
  assert.deepEqual(reviewPermissionProfile(parent), {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/project", access: "read" },
        { path: "/project/private", access: "deny" },
      ],
    },
    network: { type: "managed", endpoints: [] },
  });
  assert.equal(parent.fileSystem.type === "restricted" && parent.fileSystem.entries[0]?.access, "write");
  assert.deepEqual(
    reviewPermissionProfile({ ...parent, fileSystem: { type: "unrestricted" } }),
    compilePermissionProfile(":read-only", { workspaceRoots: [] }).profile,
  );
  assert.throws(() => reviewPermissionProfile({ type: "disabled" }), /managed sandbox/);
  assert.throws(() => reviewPermissionProfile({ type: "external", network: { type: "public" } }), /managed sandbox/);
});
