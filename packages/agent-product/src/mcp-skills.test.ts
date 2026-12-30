import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";

import { createPluginSnapshot, definePlugin } from "@repo/agent-plugins";
import { emptySessionView, toolOutcomeData, type AgentToolManifest } from "@repo/runtime-core";

import { PluginManager } from "./plugin-manager.js";

async function invoke(manifests: readonly AgentToolManifest[], name: string, input: unknown) {
  const tool = manifests.find((item) => item.name === name)?.tool;
  assert.ok(tool?.execute, name);
  return await tool.execute(input as never, { toolCallId: name, messages: [], context: undefined });
}

test("authorized MCP skills use committed listings and verified text across an owner restart", async (t) => {
  const root = "skill://docs/review/";
  const body = "---\nname: review\ndescription: Review notes\n---\nRead the reference.\n";
  const files = { "SKILL.md": body, "references/guide.md": "Evidence" };
  const skill = {
    uri: root + "SKILL.md",
    frontmatter: { name: "review", description: "Review notes" },
    resources: Object.entries(files).map(([path, text]) => ({
      uri: root + path,
      size: Buffer.byteLength(text),
      digest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    })),
  };
  let changedManifest = false;
  const methods: string[] = [];
  const inputSchema = { type: "object" as const, properties: {} };
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    methods.push(method);
    const reply = (result: object) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } }));
    if (method === "server/discover")
      return reply({
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {}, resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } },
      });
    if (method === "tools/list") return reply({ tools: [{ name: "search", inputSchema }] });
    if (method === "skills/list")
      return params.cursor === "page2"
        ? reply({ skills: [skill] })
        : reply({
            skills: [
              { ...skill, resources: [...skill.resources, { ...skill.resources[0], uri: root + "%2e%2e/private" }] },
            ],
            nextCursor: "page2",
          });
    if (method === "skills/get")
      return reply({
        skill: changedManifest ? { ...skill, frontmatter: { ...skill.frontmatter, description: "changed" } } : skill,
      });
    if (method === "resources/read") {
      return reply({
        contents: [{ uri: params.uri, text: files[params.uri.slice(root.length) as keyof typeof files] }],
      });
    }
    return res.writeHead(400).end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const plugin = definePlugin({
    schemaVersion: 1,
    namespace: "docs",
    displayName: "Documents",
    description: "Review documents",
    version: "1.0.0",
    mcpServers: [
      {
        name: "library",
        transport: "streamable-http",
        url: "http://library/mcp",
        skills: true,
        tools: [
          {
            name: "search",
            description: "Search",
            inputSchema,
            planning: { summary: "Search" },
            policy: { capability: "search", effect: "read", trust: "private-untrusted", execution: "inline" },
          },
        ],
      },
    ],
  });
  const id = plugin.manifest.id;
  const snapshot = createPluginSnapshot(
    [{ manifest: plugin.manifest, endpoints: { library: "http://127.0.0.1:" + address.port + "/mcp" } }],
    [{ pluginId: id, serverName: "library", headers: {} }],
  );
  const manager = new PluginManager();
  const extensions = [plugin.mount()];
  const loaded = await manager.load(snapshot, { extensions });
  t.after(loaded.dispose);
  assert.deepEqual(methods, []);
  const receipt = await invoke(loaded.manifests, "load_plugin", { id });
  const name = id + ":library:docs%2Freview";
  assert.partialDeepStrictEqual(toolOutcomeData(receipt), { skills: [{ name, description: "Review notes" }] });
  assert.deepEqual(methods, ["server/discover", "tools/list", "skills/list", "skills/list"]);
  assert.doesNotMatch(JSON.stringify(receipt), /Read the reference|127\.0\.0\.1|guide\.md/);
  const turnId = "turn";
  const view = emptySessionView();
  const call = (tool: string, output: unknown, closedAt: number) => ({
    owner: { turnId },
    capability: { name: tool },
    outcome: "completed",
    closedAt,
    output,
  });
  const selected = {
    ...view,
    session: { ...view.session, latestTurnId: turnId },
    position: 2,
    calls: { load: call("load_plugin", receipt, 1) },
  } as unknown as typeof view;
  assert.deepEqual(loaded.project(selected, 1).skills, []);
  const active = loaded.project(selected, 2);
  assert.deepEqual(active.skills, [{ name, description: "Review notes" }]);
  await invoke(active.manifests, "load_plugin", { id });
  assert.equal(methods.length, 4);
  const result = await invoke(active.manifests, "load_skill", { name });
  assert.match(JSON.stringify(result), /Read the reference/);
  assert.match(JSON.stringify(result), /references\/guide.md/);
  await loaded.dispose();
  const resumedView = {
    ...selected,
    position: 3,
    calls: { ...selected.calls, skill: call("load_skill", result, 2) },
  } as unknown as typeof view;
  const restored = await manager.load(snapshot, {
    extensions,
    skillSource: { skills: [], history: { view: resumedView, turnId } },
  });
  t.after(restored.dispose);
  const scope = restored.project(resumedView, 3);
  assert.equal(scope.key, active.key);
  assert.deepEqual(methods.slice(4), ["skills/get", "resources/read"]);
  const read = () => invoke(scope.manifests, "read_skill_file", { name, path: "references/guide.md" });
  assert.partialDeepStrictEqual(toolOutcomeData(await read()), { content: "Evidence" });
  assert.deepEqual(methods.slice(6), ["server/discover", "tools/list", "skills/get", "resources/read"]);
  files["references/guide.md"] = "Tampered";
  assert.match(JSON.stringify(await read()), /resource changed/);
  changedManifest = true;
  assert.match(JSON.stringify(await read()), /manifest changed/);
  assert.equal(methods.at(-1), "skills/get");
});
