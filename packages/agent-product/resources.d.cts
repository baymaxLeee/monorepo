import type { BundledPlugin } from "@repo/agent-plugins";

interface Entry {
  readonly source: BundledPlugin;
  readonly access: "default" | "mcp" | { readonly requires: readonly string[] };
  readonly native: boolean;
}
declare const resources: {
  readonly shared: { readonly browser: Entry };
  readonly local: { readonly desktop: Entry };
  readonly cloud: Readonly<Record<string, Entry>>;
};
export = resources;
