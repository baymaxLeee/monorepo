import assert from "node:assert/strict";
import test from "node:test";

import {
  definePlugin,
  resolveTurnPluginSnapshot,
  toPersistedTurnPluginSnapshot,
  createPluginSnapshot,
} from "@repo/agent-plugins";
import { browserExtension } from "@repo/agent-plugins/browser";
import { fixture } from "@repo/agent-plugins/browser/testing";
import resources from "@repo/agent-product/resources";
import { loadTestPlugins } from "@repo/agent-product/testing";
import { buildAgentToolRouter, emptySessionView } from "@repo/runtime-core";
import { ModelCatalog } from "@repo/runtime-core/testing";

import { browser } from "./browser.js";
import { PluginManager } from "./plugin-manager.js";
import { createProductCatalog } from "./plugins.js";
import { pluginReceipt } from "./test/plugins.js";

const inspection = definePlugin(resources.shared["doubaowork-i18n"].source);

test("Bash gets the pinned CLI only after a committed plugin selection or an explicit skill", async (t) => {
  const snapshot = createPluginSnapshot([inspection]);
  const manager = new PluginManager();
  const version = inspection.inventory.clis[0]!.version;
  const set = await manager.load(snapshot, { extensions: [inspection.mount()] });
  t.after(set.dispose);
  const issued = await pluginReceipt(
    set.manifests.find((item) => item.name === "load_plugin")!.tool!,
    inspection.manifest.id,
  );
  assert.deepEqual(set.shellClis, []);
  assert.deepEqual(set.project(issued, 1).shellClis, []);
  assert.deepEqual(set.project(issued, 2).shellClis, ["lark-cli@" + version]);
  assert.deepEqual(set.project({ ...issued, session: { ...issued.session, latestTurnId: "next" } }, 2).shellClis, []);
  const explicit = await manager.load(snapshot, {
    extensions: [inspection.mount()],
    skillSource: { activeSkillName: "doubaowork-i18n@builtin:i18n-inspect", skills: [] },
  });
  t.after(explicit.dispose);
  assert.deepEqual(explicit.shellClis, ["lark-cli@" + version]);
});

test("a terminal browser failure withdraws the plugin from this turn after settlement only", async (t) => {
  const f = await fixture("0.0.0");
  t.after(() => f.resources.disposeAsync());
  const set = await loadTestPlugins(createPluginSnapshot([browser]), {
    extensions: [browser.mount(() => f.sandbox)],
  });
  t.after(set.dispose);
  const open = set.manifests.find((item) => item.name === "browser__open")!.tool!;
  const output = await open.execute!({ url: "https://example.com/" } as never, {
    toolCallId: "open",
    messages: [],
    context: undefined,
  });
  assert.partialDeepStrictEqual(output, {
    status: "blocked",
    error: { code: "PLUGIN_UNAVAILABLE_FOR_TURN", retryable: false },
  });
  const failed = {
    owner: { turnId: "turn" },
    capability: { name: "browser__open", metadata: open.metadata },
    outcome: "failed",
    closedAt: 2,
    error: (output as { error: unknown }).error,
    output,
  };
  const view = { ...set.issued, calls: { ...set.issued.calls, failed } } as unknown as typeof set.issued;
  assert.equal(set.project(view, 2).key, set.key);
  assert.match(set.project(view, 2).programInstructions.join(""), /browser__inspect_view/);
  const after = set.project(view, 3);
  assert.deepEqual(after.programInstructions, []);
  assert.ok(!after.manifests.some((m) => m.name === "load_plugin" || m.name.startsWith("browser__")));
  assert.deepEqual(after.skills, set.skills);
  const next = set.project({ ...view, selection: { turnId: "next" } }, 3);
  assert.ok(next.manifests.some((m) => m.name === "load_plugin"));
});

test("editing an inspection changes its package revision, never browser tools or approvals", async () => {
  const next = definePlugin({
    ...resources.shared["doubaowork-i18n"].source,
    skills: resources.shared["doubaowork-i18n"].source.skills!.map((skill) => ({
      ...skill,
      body: skill.body + "\nReview all labels.",
    })),
  });
  assert.deepEqual(browser.inventory.skills, []);
  assert.notEqual(inspection.inventory.skills[0]!.sha256, next.inventory.skills[0]!.sha256);
  assert.notEqual(inspection.manifest.digest, next.manifest.digest);
  const frozen = toPersistedTurnPluginSnapshot(createPluginSnapshot([browser, inspection]));
  await assert.rejects(
    resolveTurnPluginSnapshot(frozen, async () => createPluginSnapshot([browser, next])),
    /插件配置已变更/,
  );
  const f = await fixture();
  await using scope = f.resources;
  async function catalog(plugin?: typeof inspection) {
    const loaded = await loadTestPlugins(createPluginSnapshot(plugin ? [browser, plugin] : [browser]), {
      extensions: [browser.mount(() => f.sandbox), ...(plugin ? [plugin.mount()] : [])],
    });
    scope.defer(loaded.dispose);
    const tools = loaded.manifests.filter((t) => t.policy.pluginId === browser.manifest.id);
    const model = new ModelCatalog(buildAgentToolRouter(tools));
    return {
      tools: tools.map(({ name, policy }) => [name, policy.pluginApprovalKey]),
      digest: (await model.project(emptySessionView())).digest,
    };
  }
  const standalone = await catalog();
  assert.deepEqual(standalone, await catalog(inspection));
  assert.deepEqual(standalone, await catalog(next));
  assert.deepEqual(inspection.mount().toolNames, []);
  assert.doesNotMatch(browser.mount(() => f.sandbox).instructions, /agent-browser --help/);
  assert.doesNotMatch(
    JSON.stringify([browserExtension.instructions, browserExtension.programInstructions, browserExtension.tools]),
    /i18n-inspect|漏翻|Language settings English|each confirmed issue/iu,
  );
});

test("first load pins a private copy of nested schemas and validates the frozen digest", async (t) => {
  const raw = structuredClone(resources.cloud.knowledge!.source);
  const server = raw.mcpServers![0]!;
  assert.equal(server.transport, "streamable-http");
  const plugin = definePlugin(raw);
  const grant = { pluginId: plugin.manifest.id, serverName: server.name, headers: {} };
  const snapshot = createPluginSnapshot([plugin], [grant]);
  const original = structuredClone(snapshot);
  Object.assign(server.tools[0]!.inputSchema, { title: "changed by caller" });
  Object.assign(server.tools[0]!.policy, { effect: "write" });
  assert.deepEqual(snapshot, original);
  const first = await resolveTurnPluginSnapshot(null, async () => snapshot);
  const context = { extensions: [plugin.mount()] };
  const loaded = await new PluginManager().load(first, context);
  t.after(loaded.dispose);
  assert.ok(Object.isFrozen(first.plugins[0]!.manifest.mcpServers[0]!.tools[0]!.inputSchema));
  assert.ok(Object.isFrozen(plugin.manifest.mcpServers[0]!.tools[0]!.policy));
  const invalid = { ...snapshot, snapshotDigest: "sha256:" + "0".repeat(64) };
  await assert.rejects(new PluginManager().load(invalid, context), /digest/);
  await assert.rejects(
    resolveTurnPluginSnapshot(null, async () => invalid),
    /digest/,
  );
});

test("two mounts of the same package own distinct skills, connections, tools and grants", async (t) => {
  const entry = resources.cloud.knowledge!;
  const catalog = createProductCatalog({ work: entry, personal: entry }, {});
  const snapshot = catalog.select({
    allows: () => true,
    bind(manifest) {
      return {
        connections: manifest.mcpServers.map((server) => ({
          pluginId: manifest.id,
          serverName: server.name,
          headers: { Authorization: manifest.id },
        })),
      };
    },
  });
  const extensions = catalog.mount(snapshot, {});
  const active = await loadTestPlugins(snapshot, { extensions });
  t.after(active.dispose);
  assert.deepEqual(
    active.skills.map((s) => s.name.split(":")[0]),
    ["work@builtin", "personal@builtin"],
  );
  assert.deepEqual(
    active.manifests.filter((m) => m.policy.source === "mcp").map((m) => m.name),
    ["mcp__work__knowledge__knowledge_search", "mcp__personal__knowledge__knowledge_search"],
  );
  for (const plugin of extensions) {
    const tool = plugin.manifest.mcpServers[0]!.tools[0]!;
    const guide = plugin.loadBody("knowledge-search")!;
    assert.ok(guide.includes("`" + tool.name + "`"));
    assert.doesNotMatch(guide, /mcp__/);
  }
  assert.notEqual(extensions[0]!.executionDigest, extensions[1]!.executionDigest);
  assert.doesNotMatch(JSON.stringify(toPersistedTurnPluginSnapshot(snapshot)), /Authorization/);
});
