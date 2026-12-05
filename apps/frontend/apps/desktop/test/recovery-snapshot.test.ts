import type { PersistedTurnPluginSnapshot } from "@repo/agent-runtime";
import { describe, expect, it } from "vitest";

import type { LocalSessionSnapshot } from "../contracts/bridge.generated";
import type { LocalJournal } from "../electron/runtime/journal";
import {
  desktopRecoverySnapshot,
  restoreDesktopRecoverySnapshot,
  validateDesktopRecoverySnapshot,
} from "../electron/runtime/recovery-snapshot";

function session(): LocalSessionSnapshot {
  return {
    pluginActivations: [{ origin: "local", pluginId: "plugin", bindings: { project: "one" } }],
    clientCapabilities: { uiAgent: "ui-sdk" },
  } as unknown as LocalSessionSnapshot;
}

const settings = {
  revision: 1,
  providerId: "provider",
  model: "model",
  reasoningEffort: "medium",
  authorizationMode: "ask-for-approval",
} as ReturnType<LocalJournal["settings"]>;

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
    model: "model",
    contextWindow: 128_000,
    maxOutputTokens: 8_000,
    instructions: "system instructions",
  },
  plugins,
} as const;

describe("Desktop provisional recovery snapshot", () => {
  it("restores the admitted plugin and client capabilities before Host preparation", () => {
    const admitted = session();
    const snapshot = desktopRecoverySnapshot(admitted, settings, "delivery", capabilities);
    const stale = { ...admitted, pluginActivations: [], clientCapabilities: {} };

    restoreDesktopRecoverySnapshot(stale, snapshot);

    expect(stale.pluginActivations).toEqual(admitted.pluginActivations);
    expect(stale.clientCapabilities).toEqual({ uiAgent: "ui-sdk" });
  });

  it("rejects the Cloud-only Interaction response attempt instead of starting a Desktop owner", () => {
    const admitted = session();
    const snapshot = desktopRecoverySnapshot(admitted, settings, "delivery", capabilities);

    expect(() =>
      restoreDesktopRecoverySnapshot(admitted, {
        ...snapshot,
        execution: { ...snapshot.execution, operation: "interaction-response" },
      }),
    ).toThrow("cannot resume an Interaction response attempt");
  });

  it("fails closed when the resolved plugin or model instructions drift", () => {
    const admitted = session();
    const snapshot = desktopRecoverySnapshot(admitted, settings, "delivery", capabilities);
    const changed = {
      ...capabilities,
      provider: { ...capabilities.provider, instructions: "changed instructions" },
    };

    expect(() => validateDesktopRecoverySnapshot(admitted, snapshot, changed)).toThrow("context capabilities changed");
  });

  it("fails closed when provider limits drift before the first full boundary", () => {
    const admitted = session();
    const snapshot = desktopRecoverySnapshot(admitted, settings, "delivery", capabilities);

    expect(() =>
      validateDesktopRecoverySnapshot(admitted, snapshot, {
        ...capabilities,
        provider: { ...capabilities.provider, contextWindow: capabilities.provider.contextWindow + 1 },
      }),
    ).toThrow("provider binding changed");
  });

  it("ignores resolver instance identity while binding the canonical plugin projection", () => {
    const admitted = session();
    const snapshot = desktopRecoverySnapshot(admitted, settings, "delivery", capabilities);

    expect(() =>
      validateDesktopRecoverySnapshot(admitted, snapshot, {
        ...capabilities,
        plugins: { ...plugins, snapshotId: "renewed", snapshotDigest: "renewed" },
      }),
    ).not.toThrow();
  });
});
