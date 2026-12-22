import { isDeepStrictEqual } from "node:util";

import type { MountedExtension } from "./extension.js";
import { loadMcpServer, mcpToolName } from "./mcp.js";
import { hostedPackage } from "./package.js";
import { pluginSkills } from "./skills.js";
import { resolveSnapshot } from "./snapshot.js";
import type {
  AgentPluginContext,
  McpConnectionGrant,
  PluginRuntimeOptions,
  ResolvedTurnPluginSnapshot,
} from "./types.js";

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

/** Validate every contribution before the model can select a package. No port is activated here. */
export function preparePlugins(
  raw: ResolvedTurnPluginSnapshot,
  context: AgentPluginContext,
  resources: AsyncDisposableStack,
  signal: AbortSignal,
  options: PluginRuntimeOptions,
) {
  const snapshot = resolveSnapshot(raw);
  const extensions = new Map(context.extensions?.map((extension) => [extension.manifest.id, extension]));
  if (extensions.size !== (context.extensions?.length ?? 0)) throw new Error("Duplicate extension mount");
  const names = new Set<string>();
  const packages = snapshot.plugins.map((resolved) => {
    const plugin = resolved.manifest;
    const extension = plugin.source === "bundled" ? extensions.get(plugin.id) : undefined;
    if (plugin.source === "bundled" && (!extension || !isDeepStrictEqual(extension.manifest, plugin)))
      throw new Error("Missing or changed extension: " + plugin.id);
    if (extension) extensions.delete(plugin.id);
    const servers = plugin.mcpServers.map((server) => ({
      plugin,
      server,
      activation: resolved.activation,
      ...(extension && { executionDigest: extension.executionDigest }),
      grant: connectionGrant(snapshot.connectionGrants, plugin.id, server.name),
    }));
    const tools = [
      ...(extension?.toolNames ?? []),
      ...servers.flatMap(({ server }) => server.tools.map((tool) => mcpToolName(server.name, tool.name))),
    ];
    for (const name of tools) {
      if (names.has(name)) throw new Error("Duplicate plugin tool: " + name);
      names.add(name);
    }
    const inventory = extension?.inventory ?? hostedPackage(plugin);
    let opened: ReturnType<MountedExtension["bind"]> | undefined;
    return {
      inventory,
      tools,
      digest: plugin.digest,
      instructions: extension?.instructions ?? "",
      programInstructions: extension?.programInstructions,
      skills: extension ? pluginSkills(extension) : [],
      open() {
        signal.throwIfAborted();
        if (opened) return opened;
        const declarations = extension?.bind(resources, signal, resolved.activation) ?? { manifests: [] };
        for (const server of servers) {
          const contribution = loadMcpServer(server, { signal }, options);
          if (contribution.dispose) resources.defer(contribution.dispose);
          declarations.manifests.push(...contribution.manifests);
        }
        opened = declarations;
        return opened;
      },
    };
  });
  if (extensions.size) throw new Error("Unexpected extension mount");
  return packages;
}
