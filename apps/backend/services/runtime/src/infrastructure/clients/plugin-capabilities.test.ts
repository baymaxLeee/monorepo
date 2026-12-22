import assert from "node:assert/strict";
import test from "node:test";

import { resolveTurnPluginSnapshot, toPersistedTurnPluginSnapshot } from "@repo/agent-plugins";
import { assertBrowserContract, loadTestPlugins } from "@repo/agent-product/testing";

import { resourceGrantsSchema } from "../../application/capability.js";
import { createCloudPlugins } from "./plugin-capabilities.js";

const host = createCloudPlugins({
  internalApiToken: "workload-secret",
  knowledgeServiceUrl: "http://localhost:8010",
  canvasServiceUrl: "http://localhost:8012",
});
const lease = { sessionId: "chat", runId: "run", attemptEpoch: 1n };
const canvasLease = { ...lease, sessionId: "cv" + "a".repeat(30) };
const knowledge = { token: "opaque-resource", expiresAt: new Date(Date.now() + 1800000).toISOString() };
const canvas = { ...knowledge, bindings: { project_id: "p", canvas_id: "c" } };

test("cloud loads the tool and skill from each authorized package together", async () => {
  for (const [token, resources, expected] of [
    [lease, {}, []],
    [lease, { knowledge }, ["knowledge"]],
    [canvasLease, { knowledge, canvas }, ["knowledge", "canvas"]],
  ] as const) {
    const snapshot = host.authorizeTurn(resources, token, token.sessionId);
    const extensions = host.mount(snapshot, {
      start: async () => {
        throw new Error("browser must stay idle");
      },
      publishScreenshot: async () => {
        throw new Error("no screenshot");
      },
      uploadFiles: async () => {
        throw new Error("no upload");
      },
    });
    await assertBrowserContract(snapshot, { extensions });
    const loaded = await loadTestPlugins(snapshot, { extensions });
    try {
      const tools = loaded.manifests.map((item) => item.name);
      for (const [name, skill, tool] of [
        ["knowledge", "knowledge-search", "knowledge_search"],
        ["canvas", "canvas-context", "get_canvas_context"],
      ] as const) {
        const enabled = expected.some((value) => value === name);
        assert.equal(tools.includes("mcp__" + name + "__" + tool), enabled);
        assert.equal(
          loaded.skills.some((entry) => entry.name === name + "@builtin:" + skill),
          enabled,
        );
        if (enabled) {
          const plugin = extensions.find((item) => item.manifest.id === name + "@builtin")!;
          assert.ok(plugin.loadBody(skill)?.includes("mcp__" + name + "__" + tool));
          assert.equal(
            snapshot.plugins.find((p) => p.manifest.id === plugin.manifest.id)?.activation.endpoints?.[name],
            "http://localhost:" + (name === "knowledge" ? "8010" : "8012") + "/mcp",
          );
        }
      }
      assert.equal(tools.filter((name) => name === "load_skill").length, 1);
    } finally {
      await loaded.dispose();
    }
  }
});
test("only the authenticated product can supply opaque grants, never tool declarations or credentials", () => {
  assert.throws(() => host.authorizeTurn({ canvas }, lease, lease.sessionId));
  assert.throws(
    () => host.authorizeTurn({ canvas: knowledge }, canvasLease, canvasLease.sessionId),
    /requires binding/,
  );
  assert.throws(() => host.authorizeTurn({ other: knowledge }, lease, lease.sessionId));
  assert.throws(() =>
    host.authorizeTurn({ knowledge: { ...knowledge, expiresAt: "2000-01-01T00:00:00Z" } }, lease, lease.sessionId),
  );
  assert.throws(() => host.authorizeTurn({ knowledge }, { ...lease, attemptEpoch: 0n }, lease.sessionId));
  for (const field of ["headers", "url", "manifest", "tools"])
    assert.throws(() => resourceGrantsSchema.parse({ knowledge: { ...knowledge, [field]: "forged" } }));
});
test("attempts and App calls receive distinct proofs, only stable package state is persisted", async () => {
  const initial = host.authorizeTurn({ knowledge, canvas }, canvasLease, canvasLease.sessionId);
  const frozen = toPersistedTurnPluginSnapshot(initial);
  assert.doesNotMatch(JSON.stringify(frozen), /workload-secret|opaque-resource|X-Internal-Token|X-MCP-Resource-Grant/);
  const fresh = await resolveTurnPluginSnapshot(frozen, async () =>
    host.authorizeTurn(
      { knowledge: { ...knowledge, token: "rotated" }, canvas },
      { ...canvasLease, attemptEpoch: 2n },
      canvasLease.sessionId,
    ),
  );
  assert.equal(fresh.snapshotDigest, initial.snapshotDigest);
  assert.equal(fresh.connectionGrants[0]?.headers["X-MCP-Resource-Grant"], "rotated");
  const app = host.authorizeApp({ knowledge }, lease.sessionId, "app");
  const headers = app.connectionGrants[0]!.headers;
  assert.equal(headers["X-MCP-App-Call-ID"], "app");
  assert.equal(headers["X-Runtime-Turn-ID"], undefined);
  assert.notEqual(
    headers["X-Runtime-Scope-Credential"],
    initial.connectionGrants[0]?.headers["X-Runtime-Scope-Credential"],
  );
  await assert.rejects(
    resolveTurnPluginSnapshot(frozen, async () =>
      host.authorizeTurn({ knowledge }, canvasLease, canvasLease.sessionId),
    ),
    /插件配置/,
  );
});

test("a delegated Turn uses root product authority with its own execution fence", () => {
  const child = { sessionId: "child", runId: "child-turn", attemptEpoch: 4n };
  assert.throws(() => host.authorizeTurn({ canvas }, child, lease.sessionId));
  const snapshot = host.authorizeTurn({ canvas }, child, canvasLease.sessionId);
  const headers = snapshot.connectionGrants[0]!.headers;
  assert.equal(headers["X-Runtime-Turn-ID"], child.runId);
  assert.equal(headers["X-Runtime-Attempt-Epoch"], "4");
});

test("Chat, delegated and Canvas turns publish evidence from their own workspaces", async () => {
  const service = createCloudPlugins({
    internalApiToken: "test",
    knowledgeServiceUrl: "http://knowledge",
    canvasServiceUrl: "http://canvas",
    inspectionReport: {
      appId: "cli_report",
      appSecret: "test-private-credential",
    },
  });
  const unexpected = async () => assert.fail("No browser should start when exporting a report");
  for (const [sessionId, rootSessionId, parentToken] of [
    ["first", "first", undefined],
    ["second", "second", undefined],
    ["child", "first", undefined],
    [canvasLease.sessionId, canvasLease.sessionId, undefined],
    ["first", "first", "changed"],
  ] as const) {
    const snapshot = service.authorizeTurn({}, { ...lease, sessionId }, rootSessionId);
    const reads: string[] = [];
    const extensions = service.mount(
      snapshot,
      { start: unexpected, publishScreenshot: unexpected, uploadFiles: unexpected },
      {
        sessionId,
        read: async (path) => {
          reads.push(path);
          return null;
        },
      },
    );
    const loaded = await loadTestPlugins(snapshot, { extensions });
    try {
      const tool = loaded.manifests.find((m) => m.name === "doubaowork-i18n__publish_report")!;
      const output = await tool.tool!.execute!(
        { date: "2026-12-21", environment: "test", ...(parentToken && { parentToken }) } as never,
        {
          messages: [],
          toolCallId: "report",
          context: undefined,
        },
      );
      assert.deepEqual(reads, parentToken ? [] : ["reports/i18n-2026-12-21-test.md"]);
      if (!parentToken) assert.match(JSON.stringify(output), /Missing or empty inspection report/);
      assert.doesNotMatch(
        JSON.stringify([toPersistedTurnPluginSnapshot(snapshot), loaded.issued, output]),
        /test-private-credential|cli_report/,
      );
      assert.match(JSON.stringify(output), /failed|blocked/);
    } finally {
      await loaded.dispose();
    }
  }
});

test("report authority is frozen across recovery and approval, but the same app can rotate its secret", async () => {
  const sessionId = "inspection";
  const service = (appId?: string, appSecret = "private-first") =>
    createCloudPlugins({
      internalApiToken: "test",
      knowledgeServiceUrl: "http://knowledge",
      canvasServiceUrl: "http://canvas",
      inspectionReport: appId ? { appId, appSecret } : undefined,
    });
  const disabled = service();
  const enabled = service("cli_initial");
  const changed = service("cli_changed");
  const rotated = service("cli_initial", "private-renewed");
  const unexpected = async () => assert.fail("No browser or report access while checking authority");
  const browser = { start: unexpected, uploadFiles: unexpected, publishScreenshot: unexpected };
  const source = { sessionId, read: unexpected };
  const authorize = (host: typeof enabled, attemptEpoch = 1n) =>
    host.authorizeTurn({}, { ...lease, sessionId, attemptEpoch }, sessionId);
  const original = authorize(enabled);
  const saved = toPersistedTurnPluginSnapshot(original);
  const resume = (host: typeof enabled) => resolveTurnPluginSnapshot(saved, async () => authorize(host, 2n));
  const approval = async (host: typeof enabled) => {
    const snapshot = authorize(host);
    const loaded = await loadTestPlugins(snapshot, { extensions: host.mount(snapshot, browser, source) });
    try {
      const key = loaded.manifests.find((m) => m.name === "doubaowork-i18n__publish_report")!.policy.pluginApprovalKey!;
      assert.equal(key.session, false);
      return key.digest;
    } finally {
      await loaded.dispose();
    }
  };
  const frozenDisabled = toPersistedTurnPluginSnapshot(authorize(disabled));
  await assert.rejects(
    resolveTurnPluginSnapshot(frozenDisabled, async () => authorize(enabled, 2n)),
    /插件配置/,
  );
  const key = await approval(enabled);
  for (const host of [disabled, changed]) {
    await assert.rejects(resume(host), /插件配置/);
    assert.notEqual(await approval(host), key);
    assert.throws(() => host.mount(original, browser, source));
  }
  assert.throws(() => enabled.mount(authorize(disabled), browser, source));
  assert.throws(() => enabled.mount(original, browser, { ...source, sessionId: "other" }));
  assert.equal((await resume(rotated)).snapshotDigest, original.snapshotDigest);
  assert.equal(await approval(rotated), key);
  assert.doesNotMatch(JSON.stringify([saved, await resume(rotated)]), /private-first|private-renewed|cli_initial/);
  const child = { ...lease, sessionId: "child" };
  const childSnapshot = enabled.authorizeTurn({}, child, sessionId);
  assert.notEqual(childSnapshot.snapshotDigest, frozenDisabled.snapshotDigest);
  assert.notEqual(childSnapshot.snapshotDigest, original.snapshotDigest);
  await assert.rejects(
    resolveTurnPluginSnapshot(saved, async () => childSnapshot),
    /插件配置/,
  );
  assert.equal(enabled.authorizeApp({}, sessionId, "app").snapshotDigest, frozenDisabled.snapshotDigest);
});
