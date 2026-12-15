import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  assertPluginId,
  discoverInstalledMcpServer,
  resolveTurnPluginSnapshot,
  TurnPreparationRejectedError,
  type AgentPluginManifest,
  type McpConnectionGrant,
  type PersistedTurnPluginSnapshot,
  type PluginActivation,
  type ResolvedTurnPluginSnapshot,
  type SkillSourceEntry,
} from "@repo/runtime-core";
import { parse } from "yaml";
import { z } from "zod";

import type { LocalPluginActivation } from "../../contracts/bridge.generated";

const platformFields = z.object({
  interface: z.object({ displayName: z.string().optional() }).optional(),
  hooks: z.never().optional(),
  apps: z.never().optional(),
  onboardingSkill: z.never().optional(),
});
const manifestSchema = z.object({
  $schema: z.literal("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"),
  name: z.string().min(1),
  version: z.string().optional(),
  description: z.string().optional(),
  extensions: z.object({ "com.openai": platformFields.optional() }).optional(),
});
const skillMetadata = z.object({ name: z.string().trim().min(1).max(64), description: z.string().trim().min(1) });
const serverConfig = z.strictObject({
  type: z.literal("streamable-http"),
  url: z.url(),
  headers: z.record(z.string(), z.string()).optional(),
});
const mcpSchema = z.strictObject({
  $schema: z.literal("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"),
  mcpServers: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), serverConfig),
});
const digest = (data: string) => createHash("sha256").update(data).digest("hex");

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function resource(root: string, path: string, optional = false) {
  if (isAbsolute(path) || !inside(root, resolve(root, path))) throw new Error("插件资源超出安装目录");
  let resolved: string;
  try {
    resolved = await realpath(join(root, path));
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!inside(root, resolved)) throw new Error("插件资源超出安装目录");
  return resolved;
}

async function readManifest(root: string) {
  const file = await resource(root, "plugin.json");
  const manifest = manifestSchema.parse(JSON.parse(await readFile(file!, "utf8")));
  assertPluginId(`${manifest.name}@local`);
  for (const path of ["hooks/hooks.json", ".app.json"]) {
    if (await resource(root, path, true)) throw new Error("本地插件暂不支持 Hooks 或 Apps");
  }
  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    displayName: manifest.extensions?.["com.openai"]?.interface?.displayName || manifest.name,
  };
}

export async function importLocalPlugin(directory: string, selected: string) {
  const source = await realpath(selected);
  const manifest = await readManifest(source);
  const plugins = await installationDirectory(directory);
  if (inside(source, plugins)) throw new Error("插件源目录包含安装目录");
  const staging = await mkdtemp(join(plugins, ".install-"));
  try {
    const staged = join(staging, manifest.name);
    await cp(source, staged, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter: async (path) => {
        const info = await lstat(path);
        if (!info.isDirectory() && !info.isFile()) throw new Error("插件包只能包含普通文件和目录");
        return true;
      },
    });
    const copied = await readManifest(staged);
    if (copied.name !== manifest.name) throw new Error("导入期间插件标识发生变化");
    await readContributions(staged, copied);
    await rename(staged, join(plugins, manifest.name));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { pluginId: `${manifest.name}@local`, displayName: manifest.displayName };
}

async function installationDirectory(directory: string) {
  const root = join(directory, "plugins");
  await mkdir(root, { recursive: true, mode: 0o700 });
  return realpath(root);
}

export async function listLocalPlugins(directory: string) {
  const root = await installationDirectory(directory);
  const installed = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const manifest = await readManifest(join(root, entry.name));
    if (entry.name !== manifest.name) throw new Error("本地插件目录与插件名不一致");
    installed.push({
      pluginId: `${manifest.name}@local`,
      displayName: manifest.displayName,
    });
  }
  return installed;
}

async function skillReferences(skillRoot: string) {
  const files = new Map<string, string>();
  const references = await resource(skillRoot, "references", true);
  async function visit(path: string) {
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        files.set(relative(skillRoot, file), hash.digest("hex"));
      } else throw new Error("Skill 引用资源必须是普通文件");
    }
  }
  if (references) await visit(references);
  return files;
}

async function loadSkills(root: string, pluginId: string) {
  const bodies = new Map<string, SkillSourceEntry>();
  const skills: NonNullable<AgentPluginManifest["skills"]>[number][] = [];
  const dir = await resource(root, "skills", true);
  if (!dir) return { skills, bodies };
  const children = (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => join("skills", entry.name))
    .sort();
  for (const child of children) {
    const file = await resource(root, join(child, "SKILL.md"), true);
    if (!file) continue;
    const body = await readFile(file, "utf8");
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(body);
    if (!header) throw new Error("插件 SKILL.md 缺少 frontmatter");
    const { name, description } = skillMetadata.parse(parse(header[1]));
    const hash = digest(body);
    const qualified = `${pluginId}:${name}`;
    if (bodies.has(qualified)) throw new Error(`重复的插件 Skill ${qualified}`);
    const skillRoot = await resource(root, child);
    const references = await skillReferences(skillRoot!);
    bodies.set(qualified, {
      id: qualified,
      name: qualified,
      description,
      loadBody: async () => body.slice(header[0].length),
      ...(references.size
        ? {
            loadFile: async (path: string) => {
              const expected = references.get(path);
              if (!expected) throw new Error("该资源不在已启用 Skill 的 references 目录中");
              const file = await resource(skillRoot!, path);
              const content = await readFile(file!);
              if (createHash("sha256").update(content).digest("hex") !== expected)
                throw new Error("Skill 引用资源已变更");
              return {
                storageKind: "inline" as const,
                mimeType: "text/plain",
                content: new TextDecoder("utf-8", { fatal: true }).decode(content),
              };
            },
          }
        : {}),
    });
    skills.push({
      name,
      description,
      id: name,
      assetId: qualified,
      revisionId: digest(JSON.stringify([hash, ...references])),
      sha256: hash,
    });
  }
  return { skills, bodies };
}

async function readContributions(root: string, manifest: Awaited<ReturnType<typeof readManifest>>) {
  const { skills, bodies } = await loadSkills(root, `${manifest.name}@local`);
  const file = await resource(root, "mcp.json", true);
  const servers = file ? mcpSchema.parse(JSON.parse(await readFile(file, "utf8"))).mcpServers : {};
  for (const server of Object.values(servers)) {
    const url = new URL(server.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search)
      throw new Error("MCP 服务需要固定的 HTTP(S) 地址");
  }
  if (!skills.length && !Object.keys(servers).length)
    throw new Error(`本地插件 ${manifest.name} 没有可加载的 Skills 或 HTTP MCP 服务`);
  return { skills, bodies, servers };
}

async function readInstalledFiles(directory: string, activation: PluginActivation) {
  const id = activation.pluginId;
  try {
    assertPluginId(id);
    if (!id.endsWith("@local") || Object.keys(activation.bindings ?? {}).length) throw new Error("本地插件选择无效");
    const root = await resource(await realpath(join(directory, "plugins")), id.slice(0, -"@local".length));
    const manifest = await readManifest(root!);
    if (id !== `${manifest.name}@local`) throw new Error("本地插件身份不匹配");
    return { manifest, ...(await readContributions(root!, manifest)) };
  } catch (error) {
    // Only the installed package is validated here. Leave I/O outages and
    // remote MCP discovery failures to the host's recovery path.
    const { syscall, code } = error as NodeJS.ErrnoException;
    if (syscall && code !== "ENOENT" && code !== "ENOTDIR") throw error;
    throw new TurnPreparationRejectedError("已选本地插件缺失或无效");
  }
}

async function readInstalledPlugin(
  directory: string,
  activation: PluginActivation,
  signal: AbortSignal,
  frozen?: AgentPluginManifest,
) {
  const id = activation.pluginId;
  const { manifest, skills, bodies, servers } = await readInstalledFiles(directory, activation);
  if (
    frozen &&
    (frozen.mcpServers.length !== Object.keys(servers).length ||
      frozen.mcpServers.some((server) => servers[server.name]?.url !== server.url))
  ) {
    throw new Error("插件配置已变更，请开始新一轮会话以使用最新配置");
  }
  const grants: McpConnectionGrant[] = [];
  const mcpServers = [];
  for (const [name, server] of Object.entries(servers).sort(([a], [b]) => a.localeCompare(b))) {
    const headers = server.headers ?? {};
    mcpServers.push(await discoverInstalledMcpServer(name, server.url, headers, signal));
    grants.push({ pluginId: id, serverName: name, headers });
  }
  const release = {
    schemaVersion: 1,
    id,
    version: manifest.version ?? "local",
    displayName: manifest.displayName,
    description: manifest.description || manifest.name,
    source: "local",
    trust: "unverified",
    mcpServers,
    skills,
  } as const;
  return {
    resolved: { manifest: { ...release, digest: `sha256:${digest(JSON.stringify(release))}` }, activation },
    bodies,
    grants,
  };
}

export async function resolveLocalPlugins(
  directory: string,
  frozen: PersistedTurnPluginSnapshot | null,
  activations: LocalPluginActivation[],
  resolvePlatform: (selection: readonly PluginActivation[], signal: AbortSignal) => Promise<ResolvedTurnPluginSnapshot>,
  signal: AbortSignal,
) {
  const localIds = new Set(
    frozen
      ? frozen.plugins.filter((p) => p.manifest.source === "local").map((p) => p.manifest.id)
      : activations.filter((p) => p.origin === "local").map((p) => p.pluginId),
  );
  const bodies = new Map<string, SkillSourceEntry>();
  if (new Set(activations.map((p) => p.pluginId)).size !== activations.length)
    throw new TurnPreparationRejectedError("重复的插件标识");
  const snapshot = await resolveTurnPluginSnapshot(frozen, activations, async (selection) => {
    const selected = selection.filter((p) => !localIds.has(p.pluginId));
    const platform: ResolvedTurnPluginSnapshot = selected.length
      ? await resolvePlatform(selected, signal)
      : {
          schemaVersion: 1,
          snapshotId: digest("empty"),
          snapshotDigest: "sha256:" + digest("[]"),
          plugins: [],
          connectionGrants: [],
        };
    if (platform.plugins.some((p) => p.manifest.source === "local" || localIds.has(p.manifest.id)))
      throw new TurnPreparationRejectedError("平台与本地插件来源冲突");
    const plugins = [...platform.plugins];
    const connectionGrants = [...platform.connectionGrants];
    for (const p of selection.filter((p) => localIds.has(p.pluginId))) {
      signal.throwIfAborted();
      const installed = await readInstalledPlugin(
        directory,
        { pluginId: p.pluginId, ...(p.bindings ? { bindings: p.bindings } : {}) },
        signal,
        frozen?.plugins.find((plugin) => plugin.manifest.id === p.pluginId)?.manifest,
      );
      plugins.push(installed.resolved);
      connectionGrants.push(...installed.grants);
      for (const [name, skill] of installed.bodies) bodies.set(name, skill);
    }
    if (!localIds.size) return platform;
    const snapshotDigest = `sha256:${digest(JSON.stringify([platform.snapshotDigest, ...plugins.map((p) => p.manifest.digest)]))}`;
    return { ...platform, plugins, connectionGrants, snapshotDigest };
  });
  return { snapshot, bodies };
}
