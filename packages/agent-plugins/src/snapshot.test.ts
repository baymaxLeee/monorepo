import assert from "node:assert/strict";
import { test } from "node:test";

import { createPluginSnapshot, resolveTurnPluginSnapshot, toPersistedTurnPluginSnapshot } from "./snapshot.js";
import type { AgentPluginManifest } from "./types.js";

function knowledgeSnapshot(authorization: string, digest = `sha256:${"b".repeat(64)}`) {
  const manifest: AgentPluginManifest = {
    schemaVersion: 1,
    id: "knowledge@builtin",
    version: "1.0.0",
    digest,
    displayName: "Knowledge",
    description: "Search workspace knowledge.",
    source: "bundled",
    trust: "system",
    mcpServers: [
      {
        name: "knowledge",
        url: "http://knowledge:8010/mcp",
        requiredBindings: ["project_id"],
        tools: [
          {
            name: "knowledge_search",
            description: "Search knowledge.",
            inputSchema: { type: "object", properties: { query: { type: "string" } } },
            policy: {
              capability: "search",
              effect: "read",
              trust: "private-untrusted",
              execution: "inline",
            },
            planning: { summary: "Search knowledge." },
          },
        ],
      },
    ],
  };
  return createPluginSnapshot(
    [{ manifest, bindings: { project_id: "project-1" } }],
    [{ pluginId: manifest.id, serverName: "knowledge", headers: { authorization } }],
  );
}

test("persisted plugin snapshot strips grants and unknown secret-bearing fields", () => {
  const resolved = structuredClone(knowledgeSnapshot("Bearer must-not-persist"));
  const plugin = resolved.plugins[0]!;
  const server = plugin.manifest.mcpServers[0]!;
  Object.assign(resolved, {
    hostPrivateContext: "host-owned-private-context",
    hostPrivateRevision: 7,
    resolvedAt: "2026-11-19T00:00:00.000Z",
  });
  Object.assign(plugin, { token: "must-not-persist" });
  Object.assign(plugin.manifest, { credential: "must-not-persist" });
  Object.assign(server, { headers: { authorization: "must-not-persist" } });
  Object.assign(server.tools[0]!, { hiddenCredential: "must-not-persist" });

  const persisted = toPersistedTurnPluginSnapshot(resolved);
  const serialized = JSON.stringify(persisted);

  assert.equal("connectionGrants" in persisted, false);
  assert.equal(serialized.includes("host-owned"), false);
  assert.equal(serialized.includes("must-not-persist"), false);
  assert.deepEqual(persisted.plugins[0]?.activation.bindings, { project_id: "project-1" });
  assert.deepEqual(
    persisted.plugins[0]?.manifest.mcpServers[0]?.tools.map((tool) => tool.name),
    ["knowledge_search"],
  );
});

test("Turn recovery renews grants against the frozen plugin projection instead of resolver identity", async () => {
  const original = knowledgeSnapshot("Bearer original");
  const renewed = { ...knowledgeSnapshot("Bearer renewed"), snapshotId: "renewed-resolution" };

  const resumed = await resolveTurnPluginSnapshot(toPersistedTurnPluginSnapshot(original), async () => renewed);

  assert.equal(resumed.snapshotId, "renewed-resolution");
  assert.equal(resumed.snapshotDigest, original.snapshotDigest);
  assert.deepEqual(resumed.plugins, original.plugins);
  assert.deepEqual(resumed.connectionGrants, renewed.connectionGrants);
});

test("Turn recovery rejects a renewed plugin projection that differs from the frozen Turn", async () => {
  const original = knowledgeSnapshot("Bearer original");
  const changed = knowledgeSnapshot("Bearer renewed", `sha256:${"d".repeat(64)}`);

  await assert.rejects(
    resolveTurnPluginSnapshot(toPersistedTurnPluginSnapshot(original), async () => changed),
    /插件配置已变更/,
  );
});

test("only a validated non-secret authority digest is persisted for a bundled extension", () => {
  const manifest = { ...knowledgeSnapshot("temporary").plugins[0]!.manifest, mcpServers: [] };
  const authorityDigest = "sha256:" + "c".repeat(64);
  const resolved = createPluginSnapshot([{ manifest, authorityDigest }]);
  const persisted = toPersistedTurnPluginSnapshot(resolved);
  assert.deepEqual(persisted.plugins[0]?.activation, { pluginId: manifest.id, authorityDigest });
  assert.notEqual(resolved.snapshotDigest, createPluginSnapshot([{ manifest }]).snapshotDigest);
  for (const invalid of ["", "private-value", authorityDigest + "extra"]) {
    assert.throws(() => createPluginSnapshot([{ manifest, authorityDigest: invalid }]), /authority digest/);
  }
  assert.throws(
    () =>
      createPluginSnapshot([
        {
          manifest: { ...manifest, source: "external-mcp", trust: "unverified" },
          authorityDigest,
        },
      ]),
    /authority digest/,
  );
});
