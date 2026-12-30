// Agent Plugins §5–7. Read data only. Never resolve a schema from the network,
// import plugin code, launch a process or interpret a client's extension here.
const { lstatSync, readFileSync, readdirSync } = require("node:fs");
const { validateHeaderName, validateHeaderValue } = require("node:http");
const { isIPv4 } = require("node:net");
const { join, resolve } = require("node:path");
const Ajv = require("ajv/dist/2020");
const { parse } = require("yaml");
const { z } = require("zod");

const manifestSchema = require("./third-party/agent-plugins/plugin.schema.json");
const mcpSchema = require("./third-party/agent-plugins/mcp.schema.json");

const ajv = new Ajv({ ownProperties: true });
const validateManifest = ajv.compile(manifestSchema);
const validateName = ajv.compile(manifestSchema.properties.name);
const validateMcp = ajv.compile(mcpSchema);
const validateServer = ajv.getSchema(mcpSchema.$id + "#/$defs/server");

function check(validate, value, path) {
  if (!validate(value)) throw new Error(path + ": " + ajv.errorsText(validate.errors));
}

// Reject links at every component, including the package and skill directories.
function entry(path, directory = false, optional = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return;
  if (directory ? !stat?.isDirectory() : !stat?.isFile()) throw new Error("Invalid plugin component: " + path);
  return path;
}

function text(file) {
  const content = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  if (content.includes("\0")) throw new Error("Expected a text plugin component: " + file);
  return content;
}

function readSkillFiles(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((item) => {
      if (!prefix && item.name === "SKILL.md") return [];
      const path = entry(join(directory, item.name), item.isDirectory());
      if (item.isDirectory()) return readSkillFiles(path, prefix + item.name + "/");
      return [{ path: prefix + item.name, content: text(path) }];
    });
}

const frontmatter = z.strictObject({
  name: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  description: z.string().trim().min(1).max(1024),
  license: z.string().optional(),
  compatibility: z.string().min(1).max(500).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  "allowed-tools": z.string().optional(),
});

function readSkill(directory, name) {
  const file = entry(join(directory, "SKILL.md"), false, true);
  if (!file) return;
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/u.exec(text(file));
  if (!match) throw new Error("Missing Skill frontmatter: " + file);
  const info = frontmatter.parse(parse(match[1], { maxAliasCount: 0 }));
  if (info.name !== name) throw new Error("Unexpected skill name: " + name);
  return { ...info, body: match[2].trim(), files: readSkillFiles(directory) };
}

// Validate paths only. Args and environment values stay opaque. PLUGIN_DATA has no
// directory at discovery time and is never an allowed cwd for a bundled server.
function checkPath(root, value) {
  const [base, ...parts] = value.split("/");
  let path = root;
  for (const part of parts) {
    if (part === ".." || /[\\\0]/u.test(part)) throw new Error("Invalid MCP path");
    if (base === `\${PLUGIN_DATA}` || !part || part === ".") continue;
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("Invalid plugin component: " + path);
  }
}

function checkServer(root, name, server) {
  check(validateServer, server, name);
  if (server.type === "stdio") {
    if (server.cwd) checkPath(root, server.cwd);
    const executable = server.command;
    if (executable.startsWith("./")) {
      if (executable.endsWith("/") || executable.endsWith("/.")) throw new Error("Invalid relative command");
      checkPath(root, executable);
    } else if (/[\s/\\:\0]/u.test(executable) || executable === "." || executable === "..") {
      throw new Error("Expected one executable name");
    }
    return;
  }
  const url = new URL(server.url);
  const host = url.hostname;
  const loopback = host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
  if (
    url.username ||
    url.password ||
    server.url.includes("#") ||
    !(url.protocol === "https:" || (url.protocol === "http:" && loopback))
  )
    throw new Error("Invalid MCP endpoint");
  const names = new Set();
  for (const [key, value] of Object.entries(server.headers ?? {})) {
    validateHeaderName(key);
    validateHeaderValue(key, value);
    if (names.has(key.toLowerCase())) throw new Error("Duplicate MCP header");
    names.add(key.toLowerCase());
  }
}

function readPlugin(directory) {
  const root = resolve(directory);
  entry(root, true);
  const manifest = JSON.parse(text(entry(join(root, "plugin.json"))));
  const warnings = [];
  if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
    for (const key of Object.keys(manifest)) {
      if (Object.hasOwn(manifestSchema.properties, key)) continue;
      warnings.push("Ignoring unknown plugin.json field " + key);
      delete manifest[key];
    }
  }
  check(validateManifest, manifest, "plugin.json");

  // §11.3. A bad component must not suppress an independent component.
  const errors = [];
  function component(path, load) {
    try {
      return load();
    } catch (error) {
      errors.push(path + ": " + error.message);
    }
  }
  const skills = [];
  component("skills", () => {
    const folder = entry(join(root, "skills"), true, true);
    if (!folder) return;
    for (const name of readdirSync(folder).sort()) {
      const directory = join(folder, name);
      const skill = component("skills/" + name, () => {
        if (lstatSync(directory).isFile()) return;
        return readSkill(entry(directory, true), name);
      });
      if (skill) skills.push(skill);
    }
  });
  const mcpServers = component("mcp.json", () => {
    const file = entry(join(root, "mcp.json"), false, true);
    if (!file) return;
    const config = JSON.parse(text(file));
    const servers = config?.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) check(validateMcp, config, file);
    check(validateMcp, { ...config, mcpServers: {} }, file);
    for (const [name, server] of Object.entries(servers)) {
      const valid = component("mcp.json/" + name, () => {
        checkServer(root, name, server);
        return true;
      });
      if (!valid) delete servers[name];
    }
    return servers;
  });
  return { manifest, skills, mcpServers: mcpServers ?? {}, warnings, errors };
}

module.exports = { readPlugin, validateName };
