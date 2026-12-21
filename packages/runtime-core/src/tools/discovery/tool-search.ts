import { asSchema, toolSearch } from "ai";

import type { AgentToolManifest, AgentToolPolicy, ToolExposure } from "../core/types.js";
import { appendSchemaSearchText, createToolSearchIndex } from "./tool-search-ranker.js";

const DEFAULT_TOOL_SEARCH_LIMIT = 8;

export function isDeferred(exposure: ToolExposure) {
  return exposure === "deferred" || exposure === "deferred-model-only";
}

function namespaceFor(name: string): string | undefined {
  const separator = name.lastIndexOf("__");
  return separator > 0 ? name.slice(0, separator) : undefined;
}

function toolDirectory(tools: readonly AgentToolManifest[]) {
  const available = new Map(tools.map((m) => [m.name, m]));
  let index: Promise<ReturnType<typeof createToolSearchIndex>> | undefined;
  return async (query: string, limit = DEFAULT_TOOL_SEARCH_LIMIT): Promise<AgentToolManifest[]> => {
    // Never substitute a similarly named tool when the exact name belongs to another scope.
    const name = query.trim();
    const exact = available.get(name);
    if (exact && namespaceFor(name)) return [exact];
    const prefix = name.split(/\s+/u)[0]!;
    if (prefix.endsWith("__")) {
      const namespaced = tools.filter((t) => t.name.startsWith(prefix));
      const term = name.slice(prefix.length).trim();
      if (!term) return namespaced.slice(0, limit);
      return toolDirectory(namespaced)(term, limit);
    }
    if (/^[\w.-]+__[\w.-]+$/u.test(name)) return [];
    index ??= Promise.all(
      tools.map(async (manifest) => {
        const parts = [
          typeof manifest.tool?.description === "string" ? manifest.tool.description : "",
          manifest.planning.summary,
        ];
        if (manifest.tool && "inputSchema" in manifest.tool) {
          appendSchemaSearchText(await asSchema(manifest.tool.inputSchema).jsonSchema, parts);
        }
        return {
          name: manifest.name,
          text: parts.filter(Boolean).join(" "),
          namespaceText: namespaceFor(manifest.name),
        };
      }),
    ).then(createToolSearchIndex);
    const rank = await index;
    return rank(query, limit).map(({ name }) => available.get(name)!);
  };
}

export function createToolSearch(
  tools: readonly AgentToolManifest[],
  describe?: (manifest: AgentToolManifest, description: string) => Promise<string>,
) {
  const search = toolDirectory(tools);
  return async (query: string, limit?: number) => ({
    tools: await Promise.all(
      (await search(query, limit)).map(async (m) => {
        const description = typeof m.tool?.description === "string" ? m.tool.description : m.planning.summary;
        return { name: m.name, description: describe ? await describe(m, description) : description };
      }),
    ),
  });
}

export function createToolSearchManifest(available: readonly AgentToolManifest[]): AgentToolManifest {
  const policy: AgentToolPolicy = {
    capability: "search",
    effect: "none",
    trust: "closed",
    execution: "inline",
    source: "builtin",
  };

  const deferred = available.filter((m) => isDeferred(m.exposure));
  const hasPluginLoader = available.some((m) => m.name === "load_plugin");
  const search = createToolSearch(deferred);
  const definition = toolSearch({ maxResults: DEFAULT_TOOL_SEARCH_LIMIT });
  const sources = [...new Set(deferred.map(({ name }) => namespaceFor(name) ?? name))].sort();
  const description = [
    `Find deferred tools for direct calls. Up to ${DEFAULT_TOOL_SEARCH_LIMIT} matches become callable on the next step. Use an exact namespaced name to load one tool.`,
    hasPluginLoader && "For tools from an inactive plugin, call load_plugin first and wait for it to succeed.",
    sources.length ? `Searchable sources: ${sources.join(", ")}.` : "No tools are currently searchable.",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    name: "tool_search",
    tool: {
      inputSchema: definition.inputSchema,
      outputSchema: definition.outputSchema,
      description,
      metadata: { agent: { ...policy } },
      execute: ({ query }: { query: string }) => search(query),
    },
    exposure: "direct-model-only",
    policy,
    planning: { summary: "Discover optional tools by name or description." },
    availability: "available",
  };
}
