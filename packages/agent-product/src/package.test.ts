import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { definePlugin, createPluginSnapshot, resolveTurnPluginSnapshot, type CliBinding } from "@repo/agent-plugins";
import { readPlugin } from "@repo/agent-plugins/package";
import { loadTestPlugins } from "@repo/agent-product/testing";
import { emptySessionView, toolOutcomeData, type AgentToolManifest } from "@repo/runtime-core";

import { PluginManager } from "./plugin-manager.js";
import { createProductCatalog } from "./plugins.js";

const command = {
  registryType: "npm",
  identifier: "@sample/helper",
  version: "1.2.3",
  bin: "helper",
  tool: { name: "run", description: "Run a local utility." },
} as const;
const server = { name: "sample", command: "other-mcp", args: ["serve"], version: "2.1.0" };
const adapter = {
  servers: [server],
  activate() {
    return "ready";
  },
  tools: [
    {
      name: "status",
      description: "Read service status.",
      effect: "read",
      inputSchema: { type: "object" },
      async execute(_input: unknown, status: string) {
        return status;
      },
    },
  ],
} as const;

function fixture(t: TestContext, parts: readonly string[]) {
  const directory = mkdtempSync(join(tmpdir(), "agent-plugins-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "sample");
  mkdirSync(root);
  writeFileSync(
    join(root, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "sample",
      version: "1.0.0",
      description: "Sample package",
      ...(parts.includes("cli") && { extensions: { "com.comer": { clis: [command] } } }),
    }),
  );
  if (parts.includes("skill")) {
    const skill = join(root, "skills", "notes");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: notes\ndescription: Review notes\n---\nInspect the notes.\n");
  }
  if (parts.includes("mcp"))
    writeFileSync(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { sample: { type: "stdio", command: server.command, args: server.args } },
      }),
    );
  return { root, read: () => readPlugin(directory, "sample") };
}

async function invoke(manifests: readonly AgentToolManifest[], name: string, input: unknown) {
  const tool = manifests.find((item) => item.name === name)?.tool;
  assert.ok(tool?.execute, name);
  return await tool.execute(input as never, { toolCallId: "id", messages: [], context: undefined });
}

for (const parts of [
  ["skill"],
  ["mcp"],
  ["cli"],
  ["skill", "mcp"],
  ["skill", "cli"],
  ["mcp", "cli"],
  ["skill", "mcp", "cli"],
]) {
  test("a plugin can contribute " + parts.join(" + "), async (t) => {
    const plugin = definePlugin(fixture(t, parts).read(), parts.includes("mcp") ? adapter : undefined);
    const runs: string[][] = [];
    const binding: CliBinding = {
      ...command,
      async run(args, signal) {
        signal.throwIfAborted();
        runs.push([...args]);
        return "done";
      },
    };
    const snapshot = createPluginSnapshot([plugin]);
    const mount = plugin.mount(undefined, parts.includes("cli") ? [binding] : []);
    const loaded = await loadTestPlugins(snapshot, { extensions: [mount] });
    t.after(loaded.dispose);
    assert.deepEqual(runs, []);
    assert.deepEqual(loaded.packages, [plugin.inventory]);
    assert.doesNotMatch(JSON.stringify([snapshot, loaded.packages]), /Inspect the notes/);
    const { clis, mcpServers, skills } = loaded.packages[0]!;
    assert.equal(clis.length, Number(parts.includes("cli")));
    assert.equal(mcpServers.length, Number(parts.includes("mcp")));
    assert.equal(skills.length, Number(parts.includes("skill")));
    assert.equal(loaded.manifests.length, 1 + clis.length + mcpServers.length + skills.length);
    if (clis.length) {
      const cli = loaded.manifests.find((item) => item.name === "sample__run")!;
      assert.equal(cli.policy.pluginApprovalKey?.session, false);
      assert.equal(cli.policy.effect, "unknown");
      assert.equal(cli.exposure, "deferred");
      const args = ["one argument", "two"];
      assert.equal(toolOutcomeData(await invoke([cli], cli.name, { args })), "done");
      assert.deepEqual(runs, [args]);
    }
    if (mcpServers.length) {
      assert.equal(toolOutcomeData(await invoke(loaded.manifests, "sample__status", {})), "ready");
    }
    if (skills.length) {
      const name = "sample@builtin:notes";
      assert.deepEqual(loaded.skills, [{ name, description: "Review notes" }]);
      const output = await invoke(loaded.manifests, "load_skill", { name });
      assert.partialDeepStrictEqual(toolOutcomeData(output), { name, instructions: "Inspect the notes." });
    }
    if (clis.length) {
      await loaded.dispose();
      await assert.rejects(invoke(loaded.manifests, "sample__run", { args: [] }), { name: "AbortError" });
      assert.equal(runs.length, 1);
    }
  });
}

test("a resumed Turn keeps the same catalog and never re-reads the committed Skill", async (t) => {
  const plugin = definePlugin(fixture(t, ["skill"]).read());
  const snapshot = createPluginSnapshot([plugin]);

  const first = await loadTestPlugins(snapshot, { extensions: [plugin.mount()] });
  t.after(first.dispose);
  const input = { name: first.skills[0]!.name };
  const output = await invoke(first.manifests, "load_skill", input);
  const view = emptySessionView();
  const calls = {
    read: { owner: { turnId: "turn" }, capability: { name: "load_skill" }, outcome: "completed", output },
  } as unknown as typeof view.calls;
  const resumed = await loadTestPlugins(snapshot, {
    extensions: [plugin.mount()],
    skillSource: { skills: [], history: { view: { ...view, calls }, turnId: "turn" } },
  });
  t.after(resumed.dispose);
  assert.deepEqual(resumed.skills, first.skills);
  const blocked = await invoke(resumed.manifests, "load_skill", input);
  assert.match(JSON.stringify(blocked), /SKILL_ALREADY_LOADED/u);
});

test("a distribution-only CLI neither grants model access nor requires an MCP service", async (t) => {
  const input = fixture(t, ["cli"]).read();
  const plugin = definePlugin({ ...input, clis: [{ ...command, tool: undefined }] });
  const loaded = await loadTestPlugins(createPluginSnapshot([plugin]), { extensions: [plugin.mount()] });
  t.after(loaded.dispose);
  assert.equal(loaded.packages[0]!.clis[0]!.identifier, command.identifier);
  assert.deepEqual(
    loaded.manifests.map((item) => item.name),
    ["load_plugin"],
  );
});

test("invalid packages and unapproved launch bindings fail before activation", async (t) => {
  const bare = fixture(t, []);
  assert.throws(() => definePlugin(bare.read()), /Missing plugin contributions/);
  symlinkSync(tmpdir(), join(bare.root, "skills"));
  assert.throws(bare.read, /Invalid plugin component/);
  const input = fixture(t, ["cli"]).read();
  assert.throws(() => definePlugin({ ...input, clis: [command, command] }), /Duplicate CLI/);
  assert.throws(() => definePlugin({ ...input, clis: [{ ...command, version: "latest" }] }));
  assert.throws(() => definePlugin({ ...input, clis: [{ ...command, bin: "../helper" }] }));
  const plugin = definePlugin(input);
  for (const bindings of [
    [],
    [
      {
        ...command,
        version: "2.0.0",
        async run() {
          return "unexpected";
        },
      },
    ],
  ]) {
    assert.throws(() => plugin.mount(undefined, bindings), /binding/);
  }
  const mcp = fixture(t, ["mcp"]).read();
  assert.throws(() => definePlugin(mcp), /disagree/);
  assert.throws(() => definePlugin(mcp, { ...adapter, servers: [{ ...server, args: [] }] }), /disagree/);
});

test("HTTP MCP contracts must match the package and cannot provide headers or runtime policy", (t) => {
  const { root, read } = fixture(t, ["skill", "cli"]);
  const metadata = join(root, "plugin.json");
  const input = JSON.parse(readFileSync(metadata, "utf8"));
  const mcp = join(root, "mcp.json");
  const server = { type: "streamable-http", url: "https://docs.example/mcp" };
  const config = { $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { docs: server } };
  writeFileSync(mcp, JSON.stringify(config));
  assert.throws(read, /Missing HTTP MCP contract/);
  const policy = { capability: "search", trust: "open-world", execution: "inline", effect: "read" };
  const tool = {
    name: "search",
    description: "Find docs.",
    inputSchema: { type: "object" },
    policy,
    planning: { summary: "Find docs" },
  };
  input.extensions["com.comer"].mcpContracts = { docs: { tools: [tool] } };
  writeFileSync(metadata, JSON.stringify(input));
  const plugin = definePlugin(read());
  assert.deepEqual(plugin.inventory.mcpServers, [{ name: "docs", transport: "streamable-http" }]);
  assert.equal(plugin.inventory.skills.length, 1);
  assert.equal(plugin.inventory.clis.length, 1);
  assert.equal(plugin.manifest.mcpServers[0]!.tools[0]!.name, "search");
  Object.assign(policy, { source: "builtin" });
  writeFileSync(metadata, JSON.stringify(input));
  assert.throws(() => definePlugin(read()));
  Object.assign(server, { headers: { Authorization: "forged" } });
  writeFileSync(mcp, JSON.stringify(config));
  assert.throws(read);
  writeFileSync(mcp, JSON.stringify({ ...config, mcpServers: {} }));
  assert.throws(read, /Unexpected HTTP MCP contract/);
});

test("two loaded Skills retain separate references, revisions and committed reads across recovery", async (t) => {
  const { root, read } = fixture(t, ["skill"]);
  const folder = join(root, "skills", "notes");
  mkdirSync(join(folder, "references"));
  const path = "references/check.md";
  const file = join(folder, path);
  writeFileSync(file, "workspace checklist");
  const first = definePlugin(read());
  writeFileSync(file, "browser checklist");
  const second = definePlugin({ ...read(), namespace: "other" });
  assert.notEqual(first.manifest.digest, definePlugin(read()).manifest.digest);
  const snapshot = createPluginSnapshot([first, second]);
  const extensions = [first.mount(), second.mount()];
  const initial = await loadTestPlugins(snapshot, { extensions });
  t.after(initial.dispose);
  const names = initial.skills.map((s) => s.name);
  const fileCall = (name: string, path: string) => invoke(initial.manifests, "read_skill_file", { name, path });
  assert.match(JSON.stringify(await fileCall(names[0]!, path)), /SKILL_NOT_ACTIVE/);
  const receipts = await Promise.all(names.map((name) => invoke(initial.manifests, "load_skill", { name })));
  for (const output of receipts) {
    assert.match(JSON.stringify(output), /references\/check.md/);
    assert.doesNotMatch(JSON.stringify(output), /checklist/);
  }
  for (const bad of [
    "/etc/hosts",
    "../other/references/check.md",
    "./references/check.md",
    "SKILL.md",
    "references\\check.md",
  ])
    assert.match(JSON.stringify(await fileCall(names[0]!, bad)), /SKILL_FILE_NOT_AVAILABLE/);
  const view = emptySessionView();
  const calls = Object.fromEntries(
    receipts.map((output, i) => [
      String(i),
      { owner: { turnId: "turn" }, capability: { name: "load_skill" }, outcome: "completed", output },
    ]),
  ) as unknown as typeof view.calls;
  const resumed = await loadTestPlugins(snapshot, {
    extensions,
    skillSource: { skills: [], history: { view: { ...view, calls }, turnId: "turn" } },
  });
  t.after(resumed.dispose);
  for (const [index, name] of names.entries()) {
    assert.match(JSON.stringify(await invoke(resumed.manifests, "load_skill", { name })), /SKILL_ALREADY_LOADED/);
    const output = await invoke(resumed.manifests, "read_skill_file", { name, path });
    assert.partialDeepStrictEqual(toolOutcomeData(output), {
      content: index === 0 ? "workspace checklist" : "browser checklist",
    });
  }
  symlinkSync(file, join(folder, "references", "link"));
  assert.throws(read, /Invalid plugin component/);
});

test("a mixed package binds HTTP, CLI and native tools together without executing them at registration", async (t) => {
  const raw = fixture(t, ["cli", "mcp", "skill"]).read();
  const service = {
    name: "docs",
    transport: "streamable-http" as const,
    url: "http://docs/mcp",
    requiredBindings: ["project"],
    tools: [
      {
        name: "lookup",
        description: "Lookup",
        inputSchema: { type: "object" as const },
        planning: { summary: "Lookup" },
        policy: { capability: "external", effect: "read", trust: "private-untrusted", execution: "inline" } as const,
      },
    ],
  };
  let ports = 0,
    runs = 0,
    disposed = 0;
  function build(body: string) {
    return definePlugin(
      { ...raw, mcpServers: [...raw.mcpServers!, service], skills: [{ ...raw.skills![0]!, body }] },
      {
        ...adapter,
        activate(_port: void, resources: AsyncDisposableStack) {
          ports++;
          resources.defer(() => {
            disposed++;
          });
          return "ready";
        },
      },
    );
  }
  const plugin = build("review");
  async function prepare(pkg: typeof plugin, project = "one", route = "http://localhost:9000/mcp", token = "grant") {
    const bindings = { project };
    const selected = createPluginSnapshot(
      [{ manifest: pkg.manifest, bindings, endpoints: { docs: route } }],
      [{ pluginId: pkg.manifest.id, serverName: "docs", headers: { authorization: token } }],
    );
    bindings.project = "overwritten";
    assert.equal(selected.plugins[0]!.activation.bindings!.project, project);
    const loaded = await loadTestPlugins(selected, {
      extensions: [
        pkg.mount(undefined, [
          {
            ...command,
            run: async () => {
              runs++;
              return "ok";
            },
          },
        ]),
      ],
    });
    t.after(loaded.dispose);
    const keys = loaded.manifests
      .filter((m) => m.policy.pluginId)
      .map((m) => [m.name, m.policy.pluginApprovalKey!.digest]);
    return { loaded, keys, selected };
  }
  const original = await prepare(plugin);
  assert.deepEqual(
    original.keys.map(([name]) => name),
    ["sample__run", "sample__status", "mcp__docs__lookup"],
  );
  const changed = await prepare(build("new guidance"));
  assert.notEqual(original.selected.snapshotDigest, changed.selected.snapshotDigest);
  assert.deepEqual(original.keys, changed.keys);
  const rotated = await prepare(plugin, "one", undefined, "rotated");
  assert.equal(original.selected.snapshotDigest, rotated.selected.snapshotDigest);
  assert.deepEqual(original.keys, rotated.keys);
  for (const different of [await prepare(plugin, "two"), await prepare(plugin, "one", "http://localhost:9001/mcp")]) {
    assert.notEqual(original.selected.snapshotDigest, different.selected.snapshotDigest);
    assert.equal(original.selected.plugins[0]!.manifest.digest, different.selected.plugins[0]!.manifest.digest);
    for (const [i, key] of original.keys.entries()) assert.notDeepEqual(key, different.keys[i]);
    await assert.rejects(
      resolveTurnPluginSnapshot(original.selected, async () => different.selected),
      /已变更/,
    );
  }
  assert.equal(ports, 0);
  assert.equal(runs, 0);
  await invoke(original.loaded.manifests, "sample__status", {});
  await invoke(original.loaded.manifests, "sample__status", {});
  assert.equal(ports, 1);
  assert.equal(runs, 0);
  await original.loaded.dispose();
  await original.loaded.dispose();
  assert.equal(disposed, 1);
});

test("resource-scoped skills and commands require an explicit grant even without MCP", async (t) => {
  const sample = { source: fixture(t, ["skill", "cli"]).read(), access: { requires: ["project"] }, native: false };
  const entries = { sample };
  const missing = createProductCatalog(entries, {});
  let runs = 0;
  const catalog = createProductCatalog(entries, {}, () => [
    {
      ...command,
      run: async () => {
        runs++;
        return "ok";
      },
    },
  ]);
  assert.deepEqual(catalog.select().plugins, []);
  const snapshot = catalog.select({
    allows: (name) => name === "project",
    bind() {
      throw new Error("No MCP service");
    },
  });
  assert.throws(() => missing.mount(snapshot, {}), /CLI binding/);
  const loaded = await loadTestPlugins(snapshot, { extensions: catalog.mount(snapshot, {}) });
  t.after(loaded.dispose);
  assert.equal(loaded.skills[0]!.name, "sample@builtin:notes");
  assert.equal(runs, 0);
  await invoke(loaded.manifests, "sample__run", { args: [] });
  assert.equal(runs, 1);
});

test("aborted and failed Skill reads release the slot, concurrent reads share an exclusion boundary", async (t) => {
  let reads = 0;
  const gate = Promise.withResolvers<string>();
  const controller = new AbortController();
  const set = await new PluginManager().load(createPluginSnapshot([]), {
    skillSource: {
      skills: [
        {
          name: "notes",
          description: "Notes",
          revision: "1",
          async loadBody() {
            reads++;
            if (reads === 1) return gate.promise;
            if (reads === 2) throw new Error("Unavailable");
            return "Check notes.";
          },
        },
      ],
    },
  });
  t.after(set.dispose);
  const input = { name: "notes" };
  const read = () => invoke(set.manifests, "load_skill", input);
  const pending = set.manifests[0]!.tool!.execute!(input as never, {
    abortSignal: controller.signal,
    toolCallId: "first",
    messages: [],
    context: undefined,
  });
  assert.match(JSON.stringify(await read()), /SKILL_ALREADY_LOADED/);
  controller.abort();
  gate.resolve("Cancelled");
  await Promise.resolve(pending).catch((error: unknown) =>
    assert.ok(error instanceof Error && error.name === "AbortError"),
  );
  assert.match(JSON.stringify(await read()), /Unavailable/);
  assert.partialDeepStrictEqual(toolOutcomeData(await read()), { instructions: "Check notes." });
  assert.equal(reads, 3);
});

test("cancelled attempts release partially opened native handles once in reverse order", async (t) => {
  const events: string[] = [];
  const plugin = definePlugin(fixture(t, ["mcp"]).read(), {
    ...adapter,
    activate(_port: void, resources: AsyncDisposableStack): string {
      for (const name of ["process", "connection"])
        resources.defer(() => {
          events.push(name);
        });
      throw new Error("Activation interrupted");
    },
  });
  const lifetime = new AbortController();
  const set = await loadTestPlugins(createPluginSnapshot([plugin]), {
    extensions: [plugin.mount()],
    signal: lifetime.signal,
  });
  t.after(set.dispose);
  assert.match(JSON.stringify(await invoke(set.manifests, "sample__status", {})), /Activation interrupted/);
  lifetime.abort();
  await set.dispose();
  await set.dispose();
  assert.deepEqual(events, ["connection", "process"]);
});
