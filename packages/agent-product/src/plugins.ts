import {
  createPluginSnapshot,
  definePlugin,
  type AgentPluginManifest,
  type CliBinding,
  type PluginPackage,
  type McpConnectionGrant,
  type MountedExtension,
  type PluginActivation,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import resources from "@repo/agent-product/resources";

type Entry = (typeof resources.shared)[string];
interface HostPlugin<Host> {
  readonly manifest: AgentPluginManifest;
  mount(host: Host): MountedExtension;
}
interface Authorization {
  allows(resource: string): boolean;
  authorityDigest?(manifest: AgentPluginManifest): string | undefined;
  bind(manifest: AgentPluginManifest): {
    bindings?: PluginActivation["bindings"];
    endpoints?: PluginActivation["endpoints"];
    connections: McpConnectionGrant[];
  };
}

type CommandResolver<Host> = (host: Host, pkg: PluginPackage) => readonly CliBinding[];

function portable<Host>(name: string, source: Entry["source"], commands?: CommandResolver<Host>): HostPlugin<Host> {
  const plugin = definePlugin(source, undefined, name);
  const direct = plugin.inventory.clis.some((cli) => cli.tool);
  return {
    manifest: plugin.manifest,
    mount: (host) => plugin.mount(undefined, direct ? commands?.(host, plugin.inventory) : []),
  };
}

function targetEntries(target: "local" | "cloud") {
  const extra = resources[target];
  for (const key of Object.keys(extra))
    if (Object.hasOwn(resources.shared, key)) throw new Error("Duplicate plugin registration: " + key);
  return { ...resources.shared, ...extra };
}

/** Compile the build target once. A Turn's snapshot is the sole selection used at mount time. */
export function createProductCatalog<Host>(
  target: "local" | "cloud" | Readonly<Record<string, Entry>>,
  adapters: Readonly<Record<string, HostPlugin<Host>>>,
  commands?: CommandResolver<Host>,
) {
  const entries: Readonly<Record<string, Entry>> = typeof target === "string" ? targetEntries(target) : target;
  const catalog = new Map<string, { plugin: HostPlugin<Host>; required: readonly string[] }>();
  for (const [name, entry] of Object.entries(entries)) {
    if (entry.native !== Object.hasOwn(adapters, name))
      throw new Error("Missing or unexpected product adapter: " + name);
    const plugin: HostPlugin<Host> = entry.native ? adapters[name]! : portable(name, entry.source, commands);
    const { manifest } = plugin;
    if (manifest.id !== name + "@builtin" || manifest.version !== entry.source.version || catalog.has(manifest.id))
      throw new Error("Invalid product registration: " + name);
    const servers = manifest.mcpServers.map((s) => s.name);
    const access = entry.access;
    const scopes = access === "default" ? [] : access === "mcp" ? servers : access.requires;
    if (access !== "default" && !scopes.length) throw new Error("Missing product resource scope: " + name);
    catalog.set(manifest.id, { plugin, required: [...new Set([...scopes, ...servers])] });
  }
  for (const key of Object.keys(adapters))
    if (!Object.hasOwn(entries, key)) throw new Error("Unknown product adapter: " + key);

  return {
    select(authorization?: Authorization) {
      const selected = [];
      const grants: McpConnectionGrant[] = [];
      for (const {
        plugin: { manifest },
        required,
      } of catalog.values()) {
        if (!required.every((name) => authorization?.allows(name))) continue;
        const authorityDigest = authorization?.authorityDigest?.(manifest);
        if (manifest.mcpServers.length) {
          const { connections, ...activation } = authorization!.bind(manifest);
          grants.push(...connections);
          selected.push({ manifest, authorityDigest, ...activation });
        } else selected.push({ manifest, authorityDigest });
      }
      return createPluginSnapshot(selected, grants);
    },
    mount(snapshot: ResolvedTurnPluginSnapshot, host: Host) {
      return snapshot.plugins.flatMap(({ manifest }) => {
        if (manifest.source !== "bundled") return [];
        const item = catalog.get(manifest.id);
        if (!item || item.plugin.manifest.digest !== manifest.digest)
          throw new Error("Missing or changed product plugin: " + manifest.id);
        return [item.plugin.mount(host)];
      });
    },
  };
}
