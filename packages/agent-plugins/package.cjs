// Both Node hosts and client builds use this reader for explicitly selected package roots.
const { lstatSync, readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { parse } = require("yaml");
const { z } = require("zod");

const metadata = z.strictObject({
  $schema: z.literal("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  extensions: z
    .strictObject({
      "com.comer": z.strictObject({
        displayName: z.string().optional(),
        clis: z.array(z.unknown()).optional(),
        mcpContracts: z
          .record(
            z.string(),
            z.strictObject({
              tools: z.array(z.unknown()).min(1),
              requiredBindings: z.array(z.string()).optional(),
              optionalBindings: z.array(z.string()).optional(),
            }),
          )
          .optional(),
      }),
    })
    .optional(),
});
const mcp = z.strictObject({
  $schema: z.literal("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"),
  mcpServers: z.record(
    z.string(),
    z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("stdio"),
        command: z.string(),
        args: z.array(z.string()).optional(),
      }),
      z.strictObject({ type: z.literal("streamable-http"), url: z.string() }),
    ]),
  ),
});

// Reject links at every component, including the package and skill directories.
function entry(dir, name, directory = false, optional = false) {
  const path = join(dir, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return;
  if (directory ? !stat?.isDirectory() : !stat?.isFile()) throw new Error("Invalid plugin component: " + path);
  return path;
}

function readSkill(root, name) {
  const file = entry(entry(root, name, true), "SKILL.md");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/u.exec(readFileSync(file, "utf8"));
  if (!match) throw new Error("Missing Skill frontmatter: " + file);
  const info = z
    .strictObject({ name: z.literal(name), description: z.string() })
    .parse(parse(match[1], { maxAliasCount: 0 }));
  return { ...info, body: match[2].trim() };
}

function readPlugin(directory, name) {
  if (!/^[a-z][a-z0-9-]*$/u.test(name)) throw new Error("Invalid plugin name");
  const root = entry(directory, name, true);
  const manifest = metadata.parse(JSON.parse(readFileSync(entry(root, "plugin.json"), "utf8")));
  if (manifest.name !== name) throw new Error("Unexpected plugin identity: " + name);
  const config = entry(root, "mcp.json", false, true);
  const servers = config ? mcp.parse(JSON.parse(readFileSync(config, "utf8"))).mcpServers : {};
  const { mcpContracts = {}, ...attributes } = manifest.extensions?.["com.comer"] ?? {};
  const contracts = new Map(Object.entries(mcpContracts));
  const mcpServers = Object.entries(servers).map(([name, server]) => {
    if (server.type === "stdio")
      return { name, transport: server.type, command: server.command, args: server.args ?? [] };
    const contract = contracts.get(name);
    if (!contract) throw new Error("Missing HTTP MCP contract: " + name);
    contracts.delete(name);
    return { name, transport: server.type, url: server.url, ...contract };
  });
  if (contracts.size) throw new Error("Unexpected HTTP MCP contract");
  const skills = entry(root, "skills", true, true);
  return {
    schemaVersion: 1,
    namespace: name,
    version: manifest.version,
    description: manifest.description,
    displayName: name,
    ...attributes,
    mcpServers,
    skills: skills
      ? readdirSync(skills)
          .sort()
          .map((name) => readSkill(skills, name))
      : [],
  };
}

module.exports = { readPlugin };
