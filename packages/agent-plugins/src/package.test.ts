import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { readPlugin } from "@repo/agent-plugins/package";
import { emptySessionView, toolOutcomeData, type AgentToolManifest } from "@repo/runtime-core";

import { definePlugin, PluginManager, createPluginSnapshot, type CliBinding } from "./index.js";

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
    const loaded = await new PluginManager().load(snapshot, { extensions: [mount] });
    t.after(loaded.dispose);
    assert.deepEqual(runs, []);
    assert.deepEqual(loaded.packages, [plugin.inventory]);
    assert.doesNotMatch(JSON.stringify([snapshot, loaded.packages]), /Inspect the notes/);
    const { clis, mcpServers, skills } = loaded.packages[0]!;
    assert.equal(clis.length, Number(parts.includes("cli")));
    assert.equal(mcpServers.length, Number(parts.includes("mcp")));
    assert.equal(skills.length, Number(parts.includes("skill")));
    assert.equal(loaded.manifests.length, clis.length + mcpServers.length + skills.length);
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
      assert.deepEqual(toolOutcomeData(output), { name, instructions: "Inspect the notes." });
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
  const manager = new PluginManager();
  const first = await manager.load(snapshot, { extensions: [plugin.mount()] });
  t.after(first.dispose);
  const input = { name: first.skills[0]!.name };
  const output = await invoke(first.manifests, "load_skill", input);
  const view = emptySessionView();
  const calls = {
    read: { owner: { turnId: "turn" }, capability: { name: "load_skill" }, outcome: "completed", output },
  } as unknown as typeof view.calls;
  const resumed = await manager.load(snapshot, {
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
  const loaded = await new PluginManager().load(createPluginSnapshot([plugin]), { extensions: [plugin.mount()] });
  t.after(loaded.dispose);
  assert.equal(loaded.packages[0]!.clis[0]!.identifier, command.identifier);
  assert.deepEqual(loaded.manifests, []);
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
    await assert.rejects(
      new PluginManager().load(createPluginSnapshot([plugin]), { extensions: [plugin.mount(undefined, bindings)] }),
      /binding/,
    );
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
