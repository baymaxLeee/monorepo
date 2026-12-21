import { asSchema, toolSearch } from "ai";

import type { AgentToolManifest, AgentToolPolicy } from "../core/types.js";
import { appendSchemaSearchText, createToolSearchIndex } from "./tool-search-ranker.js";

const DEFAULT_TOOL_SEARCH_LIMIT = 8;

function namespaceFor(name: string): string | undefined {
  const separator = name.lastIndexOf("__");
  return separator > 0 ? name.slice(0, separator) : undefined;
}

export function createToolSearchManifest(
  deferred: readonly AgentToolManifest[] = [],
  expandable: readonly AgentToolManifest[] = [],
): AgentToolManifest {
  const policy: AgentToolPolicy = {
    capability: "search",
    effect: "none",
    trust: "closed",
    execution: "inline",
    source: "builtin",
  };

  let index: Promise<ReturnType<typeof createToolSearchIndex>> | undefined;
  const search = async (query: string) => {
    // Every hit becomes a declaration on subsequent steps. A qualified lookup
    // already identifies one deferred tool and needs no schema scan.
    const exact = availableTools.get(query.trim());
    if (exact && (namespaceFor(exact.name) || expandable.some((m) => m.name === exact.name))) return [exact];
    index ??= Promise.all(
      deferred.map(async (manifest) => {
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
    return rank(query, DEFAULT_TOOL_SEARCH_LIMIT).map(({ name }) => availableTools.get(name)!);
  };
  const definition = toolSearch({ maxResults: DEFAULT_TOOL_SEARCH_LIMIT });
  const availableTools = new Map(
    [...deferred, ...expandable].map((manifest) => [
      manifest.name,
      {
        name: manifest.name,
        description:
          !manifest.discoveredInputSchema && typeof manifest.tool?.description === "string"
            ? manifest.tool.description
            : manifest.planning.summary,
      },
    ]),
  );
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
      execute: async ({ query }: { query: string }) => ({ tools: await search(query) }),
    },
    exposure: "direct-model-only",
    policy,
    planning: { summary: "Discover optional tools by name or description." },
    availability: "available",
  };
}
