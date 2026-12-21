import type { PersistedTurnPluginSnapshot } from "@repo/runtime-core";
import { describe, expect, it } from "vitest";

import { localRecoverySnapshot, validateLocalRecoverySnapshot } from "../src/runtime/recovery-snapshot";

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
        source: "bundled",
        trust: "system",
        mcpServers: [],
        skills: [
          { id: "skill", name: "skill", description: "Skill", assetId: "asset", revisionId: "one", sha256: "one" },
        ],
      },
    },
  ],
};

const capabilities = {
  memory: null,
  provider: {
    providerId: "provider",
    binding: "a".repeat(64),
    supportsImageInput: true,
    model: "model",
    contextWindow: 128_000,
    maxOutputTokens: 8_000,
  },
  plugins,
} as const;

describe("Local provisional recovery snapshot", () => {
  it("rejects a change to personal memory without putting it in the snapshot", () => {
    const snapshot = localRecoverySnapshot("delivery", {
      ...capabilities,
      memory: { personal: "private text", topics: [] },
    });
    expect(JSON.stringify(snapshot)).not.toContain("private text");
    expect(() => validateLocalRecoverySnapshot(snapshot, capabilities)).toThrow("context capabilities changed");
  });
  it("records the admitted plugin activations", () => {
    const snapshot = localRecoverySnapshot("delivery", capabilities);
    expect(snapshot.execution.pluginActivations).toEqual([{ pluginId: "plugin", bindings: { project: "one" } }]);
  });

  it("fails closed when the gateway binding changes even for the same model", () => {
    const snapshot = localRecoverySnapshot("delivery", capabilities);
    const changed = {
      ...capabilities,
      provider: { ...capabilities.provider, binding: "b".repeat(64) },
    };

    expect(() => validateLocalRecoverySnapshot(snapshot, changed)).toThrow("context capabilities changed");
  });

  it("fails closed when provider limits drift before the first full boundary", () => {
    const snapshot = localRecoverySnapshot("delivery", capabilities);

    expect(() =>
      validateLocalRecoverySnapshot(snapshot, {
        ...capabilities,
        provider: { ...capabilities.provider, contextWindow: capabilities.provider.contextWindow + 1 },
      }),
    ).toThrow("provider binding changed");
  });

  it("ignores resolver instance identity while binding the canonical plugin projection", () => {
    const snapshot = localRecoverySnapshot("delivery", capabilities);

    expect(() =>
      validateLocalRecoverySnapshot(snapshot, {
        ...capabilities,
        plugins: { ...plugins, snapshotId: "renewed", snapshotDigest: "renewed" },
      }),
    ).not.toThrow();
  });
});
