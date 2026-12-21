import { createPluginSnapshot, toPersistedTurnPluginSnapshot, type AgentPluginManifest } from "@repo/agent-plugins";
import { describe, expect, it } from "vitest";

import { localRecoverySnapshot, validateLocalRecoverySnapshot } from "../src/runtime/recovery-snapshot";

const manifest: AgentPluginManifest = {
  schemaVersion: 1,
  id: "docs@external",
  version: "1.0.0",
  digest: `sha256:${"c".repeat(64)}`,
  displayName: "Docs",
  description: "Read documents in a project.",
  source: "external-mcp",
  trust: "verified",
  mcpServers: [
    {
      name: "docs",
      url: "https://docs.example/mcp",
      requiredBindings: ["project"],
      tools: [
        {
          name: "search",
          description: "Search documents.",
          inputSchema: { type: "object" },
          policy: { capability: "external", effect: "read", trust: "open-world", execution: "inline" },
          planning: { summary: "Search documents." },
        },
      ],
    },
  ],
};

function projectSnapshot(project: string) {
  return toPersistedTurnPluginSnapshot(
    createPluginSnapshot(
      [{ manifest, bindings: { project } }],
      [{ pluginId: manifest.id, serverName: "docs", headers: { Authorization: "Bearer docs" } }],
    ),
  );
}

const plugins = projectSnapshot("one");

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
  it("binds activation changes to the context digest without copying the host plugin snapshot", () => {
    const snapshot = localRecoverySnapshot("delivery", capabilities);
    expect(snapshot.execution).not.toHaveProperty("pluginActivations");
    const changed = projectSnapshot("two");
    expect(() => validateLocalRecoverySnapshot(snapshot, { ...capabilities, plugins: changed })).toThrow(
      "context capabilities changed",
    );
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
        plugins: { ...plugins, snapshotId: "renewed" },
      }),
    ).not.toThrow();
  });
});
