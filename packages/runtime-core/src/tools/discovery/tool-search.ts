import { asSchema, toolSearch } from "ai";

import type { AgentToolManifest, AgentToolPolicy } from "../core/types.js";
import { appendSchemaSearchText, createToolSearchIndex } from "./tool-search-ranker.js";

const DEFAULT_TOOL_SEARCH_LIMIT = 8;

function namespaceFor(name: string): string | undefined {
  const separator = name.lastIndexOf("__");
  return separator > 0 ? name.slice(0, separator) : undefined;
}

export function toolDirectory(tools: readonly AgentToolManifest[]) {
  const available = new Map(tools.map((m) => [m.name, m]));
  let index: Promise<ReturnType<typeof createToolSearchIndex>> | undefined;
  return async (query: string, limit = DEFAULT_TOOL_SEARCH_LIMIT): Promise<AgentToolManifest[]> => {
    // Every hit becomes a declaration on subsequent steps. A qualified lookup
    // already identifies one deferred tool and needs no schema scan.
    const exact = available.get(query.trim());
    if (exact && namespaceFor(exact.name)) return [exact];
    const prefix = query.trim().split(/\s+/u)[0]!;
    if (prefix.endsWith("__")) {
      const namespaced = tools.filter((t) => t.name.startsWith(prefix));
      const term = query.trim().slice(prefix.length).trim();
      if (!term) return namespaced.slice(0, limit);
      return toolDirectory(namespaced)(term, limit);
    }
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
export function createToolSearchManifest(deferred: readonly AgentToolManifest[] = []): AgentToolManifest {
  const policy: AgentToolPolicy = {
    capability: "search",
    effect: "none",
    trust: "closed",
    execution: "inline",
    source: "builtin",
  };

  const search = toolDirectory(deferred);
  const definition = toolSearch({ maxResults: DEFAULT_TOOL_SEARCH_LIMIT });
  const sources = [...new Set(deferred.map(({ name }) => namespaceFor(name) ?? name))].sort();
  const description = sources.length
    ? `${definition.description} Use an exact namespaced tool name to load it alone. Searchable sources: ${sources.join(", ")}.`
    : definition.description;
  return {
    name: "tool_search",
    tool: {
      inputSchema: definition.inputSchema,
      outputSchema: definition.outputSchema,
      description,
      metadata: { agent: { ...policy } },
      execute: async ({ query }: { query: string }) => ({
        tools: (await search(query)).map((m) => ({
          name: m.name,
          description: typeof m.tool?.description === "string" ? m.tool.description : m.planning.summary,
        })),
      }),
    },
    exposure: "direct-model-only",
    policy,
    planning: { summary: "Discover optional tools by name or description." },
    availability: "available",
  };
}
