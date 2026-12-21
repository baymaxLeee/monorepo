import { isDeepStrictEqual } from "node:util";

import { loadMcpServer } from "./mcp.js";
import { hostedPackage } from "./package.js";
import { bindPluginSkills, resolveSkills } from "./skills.js";
import type {
  AgentPluginContext,
  McpConnectionGrant,
  PluginRuntimeOptions,
  ResolvedPluginSet,
  ResolvedTurnPluginSnapshot,
} from "./types.js";
import { validateResolvedSnapshot } from "./validation.js";

function connectionGrant(
  grants: readonly McpConnectionGrant[],
  pluginId: string,
  serverName: string,
): McpConnectionGrant {
  const matches = grants.filter((grant) => grant.pluginId === pluginId && grant.serverName === serverName);
  if (matches.length !== 1) {
    throw new Error(`agent plugin ${pluginId} MCP server ${serverName} requires exactly one connection grant`);
  }
  return matches[0]!;
}

/** Turn-scoped loader for a snapshot authorized by the cloud or local host. */
export class PluginManager {
  readonly #options: PluginRuntimeOptions;

  constructor(options: PluginRuntimeOptions = {}) {
    this.#options = options;
  }

  async load(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext): Promise<ResolvedPluginSet> {
    validateResolvedSnapshot(snapshot);
    await using acquired = new AsyncDisposableStack();
    const packages = [];
    const manifests = [];
    const skills = [];
    const instructions: string[] = [];
    const lifetime = new AbortController();
    const signal = context.signal ? AbortSignal.any([context.signal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    const extensions = new Map(context.extensions?.map((extension) => [extension.manifest.id, extension]));
    if (extensions.size !== (context.extensions?.length ?? 0)) throw new Error("Duplicate extension mount");

    for (const resolved of snapshot.plugins) {
      const plugin = resolved.manifest;
      const extension = plugin.source === "bundled" ? extensions.get(plugin.id) : undefined;
      if (plugin.source === "bundled" && (!extension || !isDeepStrictEqual(extension.manifest, plugin)))
        throw new Error("Missing or changed extension: " + plugin.id);
      const inventory = extension?.inventory ?? hostedPackage(plugin);
      packages.push(inventory);
      if (extension) {
        manifests.push(...extension.bind(acquired, signal));
        if (extension.instructions) instructions.push(extension.instructions);
      }
      for (const skill of inventory.skills) {
        const body = extension?.loadBody(skill.id);
        if (!body) throw new Error("Missing extension skill: " + skill.id);
        skills.push({ ...skill, pluginId: plugin.id, loadBody: async () => body });
      }
      for (const server of plugin.mcpServers) {
        const contribution = loadMcpServer(
          {
            plugin,
            activation: resolved.activation,
            server,
            grant: connectionGrant(snapshot.connectionGrants, plugin.id, server.name),
          },
          context,
          this.#options,
        );
        if (contribution.dispose) acquired.defer(contribution.dispose);
        manifests.push(...contribution.manifests);
      }
    }
    const source = bindPluginSkills(skills, context.skillSource);
    const catalog = resolveSkills(source);
    manifests.push(...catalog.manifests);
    acquired.defer(() => lifetime.abort());
    const resources = acquired.move();
    return {
      snapshotId: snapshot.snapshotId,
      snapshotDigest: snapshot.snapshotDigest,
      manifests,
      packages,
      instructions,
      skills: catalog.skills,
      selectedSkill: source.skills.find((entry) => entry.name === source.activeSkillName),
      dispose: () => resources.disposeAsync(),
    };
  }
}
