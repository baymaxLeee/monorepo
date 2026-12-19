import { isDeepStrictEqual } from "node:util";

import { loadMcpServer } from "./mcp.js";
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
    const activePlugins = [];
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
      activePlugins.push(plugin);
      if (plugin.source === "bundled") {
        const extension = extensions.get(plugin.id);
        if (!extension || !isDeepStrictEqual(extension.manifest, plugin))
          throw new Error("Missing or changed extension: " + plugin.id);
        manifests.push(...extension.bind(acquired, signal));
        if (extension.instructions) instructions.push(extension.instructions);
        for (const skill of plugin.skills ?? []) {
          const body = extension.bodies.get(skill.id);
          if (!body) throw new Error("Missing extension skill: " + skill.id);
          skills.push({ ...skill, pluginId: plugin.id, loadBody: async () => body });
        }
        continue;
      }
      skills.push(...(plugin.skills ?? []).map((skill) => ({ pluginId: plugin.id, ...skill })));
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
    acquired.defer(() => lifetime.abort());
    const resources = acquired.move();
    return {
      snapshotId: snapshot.snapshotId,
      snapshotDigest: snapshot.snapshotDigest,
      manifests,
      activePlugins,
      instructions,
      skills,
      dispose: () => resources.disposeAsync(),
    };
  }
}
