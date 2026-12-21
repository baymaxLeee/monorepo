import assert from "node:assert/strict";
import test from "node:test";

import {
  definePlugin,
  createPluginSnapshot,
  resolveTurnPluginSnapshot,
  toPersistedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import type { AgentPluginContext, AgentPluginManifest, ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import { loadTestPlugins } from "@repo/agent-product/testing";
import { emptySessionView, buildAgentToolRouter, toolFailed } from "@repo/runtime-core";
import { ModelCatalog } from "@repo/runtime-core/testing";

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

function snapshot(plugin = manifest()): ResolvedTurnPluginSnapshot {
  return createPluginSnapshot(
    [{ manifest: plugin }],
    [
      {
        pluginId: plugin.id,
        serverName: plugin.mcpServers[0]!.name,
        headers: { "X-Caller-Service": "runtime" },
      },
    ],
  );
}

void test("plugin manager freezes trusted snapshot ownership without connecting eagerly", async () => {
  const resolved = snapshot();
  const loaded = await loadTestPlugins(resolved, context);
  assert.equal(loaded.snapshotId, resolved.snapshotId);
  assert.deepEqual(
    loaded.packages.map((plugin) => plugin.id),
    ["knowledge@external"],
  );
  assert.deepEqual(
    loaded.manifests.map((tool) => tool.name),
    ["load_plugin", "mcp__knowledge__search"],
  );
  assert.equal(loaded.manifests[1]?.policy.pluginId, "knowledge@external");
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
    const loaded = await loadTestPlugins(snapshot, context);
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
  for (const field of [
    { source: "builtin" },
    { codeModeCaller: true },
    { pluginApprovalKey: { digest: "fake", session: true } },
  ]) {
    const resolved = structuredClone(snapshot());
    Object.assign(resolved.plugins[0]!.manifest.mcpServers[0]!.tools[0]!.policy, field);
    await assert.rejects(
      resolveTurnPluginSnapshot(null, async () => resolved),
      /runtime-owned fields/,
    );
  }
});

void test("plugin manager rejects duplicate and ungranted snapshots", async () => {
  const resolved = snapshot();
  await assert.rejects(
    loadTestPlugins({ ...resolved, plugins: [...resolved.plugins, ...resolved.plugins] }, context),
    /duplicate plugin identities/,
  );
  await assert.rejects(
    loadTestPlugins({ ...resolved, connectionGrants: [] }, context),
    /requires exactly one connection grant/,
  );
});

void test("external plugins cannot elevate themselves to system trust", async () => {
  const resolved = structuredClone(snapshot(manifest("github@external")));
  resolved.plugins[0]!.manifest.trust = "system";
  await assert.rejects(loadTestPlugins(resolved, context), /cannot claim system trust/);
});

void test("plugins cannot expose unsafe tools to Code Mode", async () => {
  const resolved = structuredClone(snapshot());
  const tool = resolved.plugins[0]!.manifest.mcpServers[0]!.tools[0]!;
  tool.policy = { ...tool.policy, callableByCodeMode: true, effect: "write" };
  await assert.rejects(loadTestPlugins(resolved, context), /Code Mode tool search has an unsafe policy/);
});

test("grants are bound to a declared server of the selected plugin", async () => {
  const original = snapshot();
  await assert.rejects(
    loadTestPlugins(
      {
        ...original,
        connectionGrants: [...original.connectionGrants, { ...original.connectionGrants[0]!, serverName: "unlisted" }],
      },
      context,
    ),
    /undeclared MCP server/,
  );
});

void test("host extensions validate the whole release before acquiring any resources", async () => {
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

  let disposed = 0;
  const mount = first.mount(() => () => {
    disposed++;
  });
  assert.throws(() => createPluginSnapshot([first, first]), /duplicate plugin/);
  await assert.rejects(loadTestPlugins(frozen, {}), /Missing or changed extension/);
  await assert.rejects(
    loadTestPlugins(frozen, { extensions: [mount, extension("reports", "Changed.").mount(() => () => {})] }),
    /changed/,
  );
  assert.equal(disposed, 0);
  const loaded = await loadTestPlugins(structuredClone(frozen), { extensions: [mount, second.mount(() => () => {})] });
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
  const inspect = loaded.manifests.find((item) => item.name === "workflow__inspect")!.tool!;
  await inspect.execute!({} as never, { messages: [], toolCallId: "inspect", context: undefined });
  await loaded.dispose();
  await loaded.dispose();
  assert.equal(disposed, 1);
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
  const {
    manifests: [manifest],
  } = plugin.mount(undefined).bind(resources, lifetime.signal);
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
  const {
    manifests: [manifest],
  } = plugin.mount(undefined).bind(resources, new AbortController().signal);
  const output = await manifest!.tool!.execute!({} as never, { toolCallId: "image", messages: [], context: undefined });
  assert.equal((output as { status: string }).status, "failed");
  assert.doesNotMatch(JSON.stringify(output), /unpublished/u);
});

void test("active plugins share one catalog without granting access to excluded tools or retrying failures", async () => {
  const calls: string[] = [];
  const starts: string[] = [];
  function plugin(namespace: string, callableByCodeMode = true) {
    return definePlugin(
      {
        schemaVersion: 1,
        namespace,
        version: "1.0.0",
        displayName: namespace,
        description: "Record a value",
      },
      {
        activate() {
          starts.push(namespace);
          return namespace;
        },
        tools: [
          {
            name: "record",
            codeMode: callableByCodeMode ? "shared" : undefined,
            effect: "unknown",
            description: "Record one value",
            inputSchema: {
              type: "object",
              required: ["value"],
              additionalProperties: false,
              properties: { value: { type: "string" } },
            },
            async execute(input, context) {
              calls.push(context + ":" + input.value);
              if (input.value === "emission")
                return toolFailed({ code: "REJECTED", message: "private failure", retryable: false });
              if (input.value === "fail") throw Object.assign(new Error("private failure"), { code: "ECONNRESET" });
              return input.value;
            },
          },
          {
            name: "other",
            effect: "unknown",
            description: "Direct only",
            inputSchema: { type: "object" },
            async execute() {
              calls.push("unexpected");
            },
          },
        ],
      },
    );
  }
  const a = plugin("alpha"),
    b = plugin("beta");
  assert.notEqual(a.manifest.digest, plugin("alpha", false).manifest.digest);
  const set = await loadTestPlugins(createPluginSnapshot([a, b]), {
    extensions: [a.mount(undefined), b.mount(undefined)],
  });
  const execute = (js: string) =>
    set.workflow.tool.execute({ js }, { toolCallId: "test", messages: [], context: undefined });
  try {
    for (const js of [
      "await tools.alpha__record({value:2})",
      "await tools.alpha__other({})",
      "await tools.record({})",
      "await tools.workflow({})",
      'await Promise.all([tools.alpha__record({value:"a"}),tools.beta__record({value:"b"})])',
    ]) {
      assert.equal((await execute(js)).status, "failed");
    }
    assert.deepEqual(starts, []);
    const combined = await execute(
      'const value=await tools.alpha__record({value:"ok"});return await tools.beta__record({value})',
    );
    assert.deepEqual(combined.data, { result: "ok", steps: ["alpha__record", "beta__record"] });
    for (const value of ["fail", "emission"]) {
      const failed = await execute(
        'try { await tools.alpha__record({value:"' + value + '"}) } catch {} await tools.beta__record({value:"again"})',
      );
      assert.equal(failed.status, "failed");
      assert.doesNotMatch(JSON.stringify(failed), /private failure/);
    }
    assert.deepEqual(starts, ["alpha", "beta"]);
  } finally {
    await set.dispose();
  }
  await assert.rejects(execute('await tools.alpha__record({value:"late"})'), /abort/iu);
  assert.deepEqual(calls, ["alpha:ok", "beta:ok", "alpha:fail", "alpha:emission"]);
});
