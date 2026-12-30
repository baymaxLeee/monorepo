// Only explicitly selected, reviewed packages can become a bundled release.
const { dirname, join } = require("node:path");
const { z } = require("zod");
const { readPlugin, validateName } = require("./portable.cjs");

const distribution = z.strictObject({ clis: z.array(z.unknown()).optional() });
const httpContract = z.strictObject({
  skills: z.literal(true).optional(),
  tools: z.array(z.unknown()).min(1),
  requiredBindings: z.array(z.string()).optional(),
  optionalBindings: z.array(z.string()).optional(),
});

function bundledServer([name, server]) {
  const contract = server.extensions?.["com.comer"];
  if (server.type === "stdio") {
    if (server.env || server.cwd || contract || server.command.startsWith("./"))
      throw new Error("Expected a host-managed MCP command: " + name);
    return { name, transport: server.type, command: server.command, args: server.args ?? [] };
  }
  if (server.type !== "streamable-http" || server.headers)
    throw new Error("Expected host-authorized Streamable HTTP: " + name);
  if (!contract) throw new Error("Missing HTTP MCP contract: " + name);
  return { name, transport: server.type, url: server.url, ...httpContract.parse(contract) };
}

function readBuiltin(name, directory = join(__dirname, "plugins")) {
  if (!validateName(name)) throw new Error("Invalid plugin name");
  const { manifest, mcpServers, skills, warnings, errors } = readPlugin(join(directory, name));
  if (manifest.name !== name) throw new Error("Unexpected plugin identity: " + name);
  for (const warning of warnings) process.emitWarning(name + ": " + warning);
  // A bundled release is approved as a whole. Never ship a partial release.
  if (errors.length) throw new Error(name + ": " + errors.join("\n"));
  if (!manifest.version?.trim()) throw new Error("Missing bundled plugin version: " + name);
  if (!manifest.description?.trim()) throw new Error("Missing bundled plugin description: " + name);
  return {
    schemaVersion: 1,
    namespace: name,
    version: manifest.version,
    description: manifest.description,
    displayName: manifest.displayName?.trim() || name,
    ...distribution.parse(manifest.extensions?.["com.comer"] ?? {}),
    mcpServers: Object.entries(mcpServers).map(bundledServer),
    // Skill metadata, including allowed-tools, never confers execution rights.
    skills: skills.map(({ name, description, body, files }) => ({ name, description, body, files })),
  };
}

// Build-time only. Resolve reviewed, self-contained npm binaries from the frozen installation.
function nativeCli({ identifier, version, bin, registryType }) {
  if (registryType !== "npm" || !Object.hasOwn(require("./package.json").devDependencies, identifier))
    throw new Error("Missing bundled CLI dependency: " + identifier);
  const path = require.resolve(identifier + "/package.json");
  const installed = require(path);
  if (
    installed.name !== identifier ||
    installed.version !== version ||
    !Object.hasOwn(installed.bin ?? {}, bin) ||
    !/^[a-z0-9][a-z0-9._-]*$/u.test(bin)
  )
    throw new Error("Unexpected CLI distribution: " + identifier);
  return { path: join(dirname(path), "bin", bin), license: join(dirname(path), "LICENSE") };
}

module.exports = { readPlugin, readBuiltin, nativeCli };
