import assert from "node:assert/strict";
import test from "node:test";

import { emptySessionView, buildAgentToolRouter } from "@repo/runtime-core";
import { ModelCatalog } from "@repo/runtime-core/testing";

import { definePlugin } from "./extension.js";
import { PluginManager } from "./manager.js";
import { createPluginSnapshot, resolveTurnPluginSnapshot, toPersistedTurnPluginSnapshot } from "./snapshot.js";
import type { AgentPluginContext, AgentPluginManifest, ResolvedTurnPluginSnapshot } from "./types.js";

const context: AgentPluginContext = {};

function manifest(id = "knowledge@external"): AgentPluginManifest {
  return {
    schemaVersion: 1,
    id,
    version: "1.0.0",
    digest: `sha256:${"a".repeat(64)}`,
    displayName: "Knowledge",
    description: "Search workspace knowledge.",
    source: "external-mcp",
    trust: "verified",
    mcpServers: [
      {
        name: "knowledge",
        url: "http://knowledge.internal/mcp",
        tools: [
          {
            name: "search",
            description: "Search workspace knowledge.",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
            policy: {
              capability: "search",
              effect: "read",
              trust: "private-untrusted",
              execution: "inline",
            },
            planning: { summary: "Search workspace knowledge." },
          },
        ],
      },
    ],
  };
}

function snapshot(
  plugin = manifest(),
  overrides: Partial<ResolvedTurnPluginSnapshot> = {},
): ResolvedTurnPluginSnapshot {
  return {
    schemaVersion: 1,
    snapshotId: "snapshot",
    snapshotDigest: `sha256:${"b".repeat(64)}`,
    plugins: [{ manifest: plugin, activation: { pluginId: plugin.id } }],
    connectionGrants: [
      {
        pluginId: plugin.id,
        serverName: plugin.mcpServers[0]!.name,
        headers: { "X-Caller-Service": "runtime" },
      },
    ],
    ...overrides,
  };
}

void test("plugin manager freezes trusted snapshot ownership without connecting eagerly", async () => {
  const loaded = await new PluginManager().load(snapshot(), context);
  assert.equal(loaded.snapshotId, "snapshot");
  assert.deepEqual(
    loaded.packages.map((plugin) => plugin.id),
    ["knowledge@external"],
  );
  assert.deepEqual(
    loaded.manifests.map((tool) => tool.name),
    ["mcp__knowledge__search"],
  );
  assert.equal(loaded.manifests[0]?.policy.pluginId, "knowledge@external");
  await loaded.dispose();
});

void test("the initial and resumed tool catalogs use the same frozen plugin fields", async (t) => {
  const plugin = manifest();
  const tool = plugin.mcpServers[0]!.tools[0]!;
  const sourceProjection = { kind: "document-results", resolver: "knowledge-document", label: "Knowledge" } as const;
  tool.policy.sourceProjection = sourceProjection;
  const resolve = async () => snapshot(structuredClone(plugin));
  const initial = await resolveTurnPluginSnapshot(null, resolve);
  const frozen = toPersistedTurnPluginSnapshot(initial);
  const resumed = await resolveTurnPluginSnapshot(frozen, resolve);

  async function catalogDigest(snapshot: ResolvedTurnPluginSnapshot) {
    const loaded = await new PluginManager().load(snapshot, context);
    t.after(() => loaded.dispose());
    const catalog = new ModelCatalog(buildAgentToolRouter(loaded.manifests));
    return (await catalog.project(emptySessionView())).digest;
  }

  assert.equal(await catalogDigest(initial), await catalogDigest(resumed));
  assert.deepEqual(initial.plugins, frozen.plugins);
  assert.deepEqual(frozen.plugins[0]!.manifest.mcpServers[0]!.tools[0]!.policy.sourceProjection, {
    kind: "document-results",
    resolver: "knowledge-document",
  });
  tool.policy.sourceProjection = { ...sourceProjection, resolver: "other-document" };
  await assert.rejects(resolveTurnPluginSnapshot(frozen, resolve), /插件配置已变更/);
});

void test("plugin resolution rejects runtime-owned policy fields before projecting the snapshot", async () => {
  const plugin = manifest();
  Object.assign(plugin.mcpServers[0]!.tools[0]!.policy, { source: "builtin" });
  await assert.rejects(
    resolveTurnPluginSnapshot(null, async () => snapshot(plugin)),
    /runtime-owned fields/,
  );
});

void test("plugin manager rejects duplicate and ungranted snapshots", async () => {
  const manager = new PluginManager();
  const plugin = manifest();
  await assert.rejects(
    () =>
      manager.load(
        snapshot(plugin, {
          plugins: [
            { manifest: plugin, activation: { pluginId: plugin.id } },
            { manifest: plugin, activation: { pluginId: plugin.id } },
          ],
        }),
        context,
      ),
    /duplicate plugin identities/,
  );
  await assert.rejects(
    () => manager.load(snapshot(plugin, { connectionGrants: [] }), context),
    /requires exactly one connection grant/,
  );
});

void test("external plugins cannot elevate themselves to system trust", async () => {
  const plugin = { ...manifest("github@external"), trust: "system" as const };
  await assert.rejects(() => new PluginManager().load(snapshot(plugin), context), /cannot claim system trust/);
});

void test("plugins cannot expose unsafe tools to Code Mode", async () => {
  const base = manifest();
  const tool = base.mcpServers[0]!.tools[0]!;
  const plugin: AgentPluginManifest = {
    ...base,
    mcpServers: [
      {
        ...base.mcpServers[0]!,
        tools: [
          {
            ...tool,
            policy: { ...tool.policy, callableByCodeMode: true, effect: "write" },
          },
        ],
      },
    ],
  };
  await assert.rejects(
    () => new PluginManager().load(snapshot(plugin), context),
    /Code Mode tool search has an unsafe policy/,
  );
});

test("grants are bound to a declared server of the selected plugin", async () => {
  const original = snapshot();
  await assert.rejects(
    new PluginManager().load(
      {
        ...original,
        connectionGrants: [...original.connectionGrants, { ...original.connectionGrants[0]!, serverName: "unlisted" }],
      },
      context,
    ),
    /undeclared MCP server/,
  );
});

void test("host extensions bind only the frozen release, and release partial acquisitions on failure", async () => {
  const extension = (namespace: string, instructions = "Follow the selected workflow.", approval?: "once") =>
    definePlugin(
      {
        schemaVersion: 1,

        namespace,

        version: "1.0.0",
        displayName: "Workflow",
        description: "Review work",
        skills: [{ name: "review", description: "Review", body: "Read the report." }],
      },
      {
        activate(dispose: () => void, resources) {
          resources.defer(dispose);
        },
        instructions,

        tools: [
          {
            name: "inspect",
            ...(approval && { approval }),
            description: "Inspect",
            inputSchema: { type: "object" },
            effect: "read",
            async execute() {
              return "ok";
            },
          },
        ],
      },
    );
  const first = extension("workflow");
  const second = extension("reports", undefined, "once");
  assert.notEqual(second.manifest.digest, extension("reports").manifest.digest);
  const external = snapshot();
  const frozen = createPluginSnapshot(
    [{ manifest: external.plugins[0]!.manifest }, first, second],
    external.connectionGrants,
  );
  const manager = new PluginManager();
  let disposed = 0;
  const mount = first.mount(() => {
    disposed++;
  });
  assert.throws(() => createPluginSnapshot([first, first]), /duplicate plugin/);
  await assert.rejects(manager.load(frozen, {}), /Missing or changed extension/);
  await assert.rejects(
    manager.load(frozen, { extensions: [mount, extension("reports", "Changed.").mount(() => {})] }),
    /changed/,
  );
  assert.equal(disposed, 1);
  const loaded = await manager.load(structuredClone(frozen), { extensions: [mount, second.mount(() => {})] });
  assert.deepEqual(
    loaded.skills.map((skill) => skill.name),
    ["workflow@builtin:review", "reports@builtin:review"],
  );
  assert.equal(loaded.manifests.filter((tool) => tool.name === "load_skill").length, 1);
  assert.equal(loaded.manifests.find((tool) => tool.name === "workflow__inspect")?.policy.source, "extension");
  assert.equal(
    loaded.manifests.find((tool) => tool.name === "workflow__inspect")?.policy.pluginApprovalKey?.session,
    true,
  );
  assert.equal(
    loaded.manifests.find((tool) => tool.name === "reports__inspect")?.policy.pluginApprovalKey?.session,
    false,
  );
  await loaded.dispose();
  await loaded.dispose();
  assert.equal(disposed, 2);
});

void test("extensions publish progress only during their own live call", async () => {
  let late: ((value: unknown) => void) | undefined;
  const plugin = definePlugin(
    {
      schemaVersion: 1,

      namespace: "steps",
      version: "1.0.0",
      displayName: "Steps",
      description: "Steps",
    },
    {
      instructions: "Run steps.",

      activate: () => {},
      tools: [
        {
          name: "check",
          description: "Check",
          effect: "read",
          inputSchema: { type: "object" },
          async execute(_input, _context, _signal, { reportProgress: report }) {
            late = report;
            report?.({ progress: 0 });
            return "done";
          },
        },
      ],
    },
  );
  await using resources = new AsyncDisposableStack();
  const lifetime = new AbortController();
  const [manifest] = plugin.mount(undefined).bind(resources, lifetime.signal);
  const progress: unknown[] = [];
  const options = {
    toolCallId: "first",
    messages: [],
    context: undefined,
    reportProgress: (value: unknown) => progress.push(value),
  };
  const output = await manifest!.tool!.execute!({} as never, options);
  late?.({ progress: 1 });
  assert.deepEqual(progress, [{ progress: 0 }]);
  assert.deepEqual(output, { ok: true, status: "completed", data: "done" });
});

void test("a workspace path alone cannot produce a successful extension publication", async () => {
  const plugin = definePlugin(
    {
      schemaVersion: 1,

      namespace: "export",
      version: "1.0.0",
      displayName: "Export",
      description: "Export",
    },
    {
      instructions: "Export files.",

      activate: () => {},
      tools: [
        {
          name: "image",
          description: "Export image",
          effect: "add",
          uiKind: "artifact",
          inputSchema: { type: "object" },
          async execute() {
            return { files: [{ workspace_path: "/workspace/unpublished.png" }] };
          },
        },
      ],
    },
  );
  await using resources = new AsyncDisposableStack();
  const [manifest] = plugin.mount(undefined).bind(resources, new AbortController().signal);
  const output = await manifest!.tool!.execute!({} as never, { toolCallId: "image", messages: [], context: undefined });
  assert.equal((output as { status: string }).status, "failed");
  assert.doesNotMatch(JSON.stringify(output), /unpublished/u);
});
