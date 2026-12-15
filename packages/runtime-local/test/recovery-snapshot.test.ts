import type { PersistedTurnPluginSnapshot } from "@repo/runtime-core";
import { describe, expect, it } from "vitest";

import type { LocalSessionSnapshot } from "../contracts/bridge.generated";
import {
  localRecoverySnapshot,
  restoreLocalRecoverySnapshot,
  validateLocalRecoverySnapshot,
} from "../src/runtime/recovery-snapshot";

function session(): LocalSessionSnapshot {
  return {
    pluginActivations: [{ origin: "local", pluginId: "plugin", bindings: { project: "one" } }],
    clientCapabilities: { uiAgent: "ui-sdk" },
  } as unknown as LocalSessionSnapshot;
}

const plugins: PersistedTurnPluginSnapshot = {
  schemaVersion: 1,
  snapshotId: "ephemeral-resolution",
  snapshotDigest: "ephemeral-digest",
  plugins: [
    {
      activation: { pluginId: "plugin", bindings: { project: "one" } },
      manifest: {
        schemaVersion: 1,
        id: "plugin",
        version: "1.0.0",
        digest: "sha256:plugin-one",
        displayName: "Plugin",
        description: "Plugin",
        source: "local",
        trust: "unverified",
        mcpServers: [],
        skills: [
          { id: "skill", name: "skill", description: "Skill", assetId: "asset", revisionId: "one", sha256: "one" },
        ],
      },
    },
  ],
};

const capabilities = {
  provider: {
    providerId: "provider",
    binding: "a".repeat(64),
    supportsImageInput: true,
    model: "model",
    contextWindow: 128_000,
    maxOutputTokens: 8_000,
    instructions: "system instructions",
  },
  plugins,
} as const;

describe("Local provisional recovery snapshot", () => {
  it("restores the admitted plugin and client capabilities before Host preparation", () => {
    const admitted = session();
    const snapshot = localRecoverySnapshot(admitted, "delivery", capabilities);
    const stale = { ...admitted, pluginActivations: [], clientCapabilities: {} };

    restoreLocalRecoverySnapshot(stale, snapshot);

    expect(stale.pluginActivations).toEqual(admitted.pluginActivations);
    expect(stale.clientCapabilities).toEqual({ uiAgent: "ui-sdk" });
  });

  it("fails closed when the resolved plugin or model instructions drift", () => {
    const admitted = session();
    const snapshot = localRecoverySnapshot(admitted, "delivery", capabilities);
    const changed = {
      ...capabilities,
      provider: { ...capabilities.provider, instructions: "changed instructions" },
    };

    expect(() => validateLocalRecoverySnapshot(admitted, snapshot, changed)).toThrow("context capabilities changed");
  });

  it("fails closed when provider limits drift before the first full boundary", () => {
    const admitted = session();
    const snapshot = localRecoverySnapshot(admitted, "delivery", capabilities);

    expect(() =>
      validateLocalRecoverySnapshot(admitted, snapshot, {
        ...capabilities,
        provider: { ...capabilities.provider, contextWindow: capabilities.provider.contextWindow + 1 },
      }),
    ).toThrow("provider binding changed");
  });

  it("ignores resolver instance identity while binding the canonical plugin projection", () => {
    const admitted = session();
    const snapshot = localRecoverySnapshot(admitted, "delivery", capabilities);

    expect(() =>
      validateLocalRecoverySnapshot(admitted, snapshot, {
        ...capabilities,
        plugins: { ...plugins, snapshotId: "renewed", snapshotDigest: "renewed" },
      }),
    ).not.toThrow();
  });
});
