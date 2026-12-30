import type { BundledPlugin } from "./src/package.js";

/** Portable discovery returns data only, without executable bindings or system trust. */
export function readPlugin(root: string): {
  manifest: { $schema: string; name: string; displayName?: string; version?: string; description?: string } & Record<
    string,
    unknown
  >;
  skills: NonNullable<BundledPlugin["skills"]>;
  mcpServers: Record<string, Record<string, unknown>>;
  warnings: string[];
  errors: string[];
};
export function readBuiltin(name: string, directory?: string): BundledPlugin;
export function nativeCli(cli: NonNullable<BundledPlugin["clis"]>[number]): { path: string; license: string };
