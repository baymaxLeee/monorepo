import type { PluginPackage } from "./package.js";

export const binaryPattern = /^[a-z0-9][a-z0-9._-]*$/u;
const identifierPattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

// The image builder reads the same reviewed distribution declarations without the host dependencies.
export function isPinnedCli(cli: { registryType: string; identifier: string; version: string; bin: string }) {
  return (
    cli.registryType === "npm" &&
    typeof cli.identifier === "string" &&
    identifierPattern.test(cli.identifier) &&
    typeof cli.version === "string" &&
    versionPattern.test(cli.version) &&
    typeof cli.bin === "string" &&
    binaryPattern.test(cli.bin)
  );
}

/** A stdio command is a server launcher. Standalone CLIs share one Bash command namespace. */
export function shellClis(...plugins: Partial<Pick<PluginPackage, "clis" | "mcpServers">>[]) {
  const commands = new Map<string, PluginPackage["clis"][number]>();
  for (const { clis = [], mcpServers = [] } of plugins) {
    for (const cli of clis) {
      if (!isPinnedCli(cli)) throw new Error("Invalid CLI distribution");
      if (mcpServers.some((server) => server.transport === "stdio" && server.command === cli.bin)) continue;
      const previous = commands.get(cli.bin);
      if (previous && (previous.identifier !== cli.identifier || previous.version !== cli.version))
        throw new Error("Conflicting CLI distributions for " + cli.bin);
      commands.set(cli.bin, cli);
    }
  }
  return [...commands.values()];
}

export function cliDirectory({ bin, version }: PluginPackage["clis"][number]) {
  return bin + "@" + version;
}
