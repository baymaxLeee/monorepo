import { asSchema, toolSearch } from "ai";

import type { AgentToolManifest, AgentToolPolicy } from "../core/types.js";
import { appendSchemaSearchText, rankToolSearch, type ToolSearchDocument } from "./tool-search-ranker.js";

const DEFAULT_TOOL_SEARCH_LIMIT = 8;

function namespaceFor(name: string): string | undefined {
  const segments = name.split("__");
  return segments.length > 2 ? segments.slice(0, -1).join("__") : undefined;
}

export function createToolSearchManifest(deferred: readonly AgentToolManifest[] = []): AgentToolManifest {
  const policy: AgentToolPolicy = {
    capability: "search",
    effect: "none",
    trust: "closed",
    execution: "inline",
    source: "builtin",
  };
  const byName = new Map(deferred.map((manifest) => [manifest.name, manifest]));
  let documents: Promise<ToolSearchDocument[]> | undefined;
  const search = async ({ query, tools }: { query: string; tools: Array<{ name: string; description?: string }> }) => {
    documents ??= Promise.all(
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
    );
    const eligible = new Set(tools.map(({ name }) => name));
    return rankToolSearch(
      query,
      (await documents).filter(({ name }) => eligible.has(name) && byName.has(name)),
      DEFAULT_TOOL_SEARCH_LIMIT,
    ).map(({ name }) => name);
  };
  const definition = toolSearch({
    maxResults: DEFAULT_TOOL_SEARCH_LIMIT,
    ...(deferred.length ? { search } : {}),
  });
  const availableTools = deferred.map((manifest) => ({
    name: manifest.name,
    description: typeof manifest.tool?.description === "string" ? manifest.tool.description : manifest.planning.summary,
  }));
  const sources = [...new Set(deferred.map(({ name }) => namespaceFor(name) ?? name))].sort();
  const description = sources.length
    ? `${definition.description} Searchable capability sources in this turn: ${sources.join(", ")}.`
    : definition.description;
  return {
    name: "tool_search",
    // The SDK consumes this result to activate deferred definitions. Keep its
    // native schema and tool-search marker instead of wrapping it in ToolOutcome.
    tool: {
      ...definition,
      description,
      metadata: { agent: { ...policy } },
      // A durable SessionProgram executes calls outside the SDK generation.
      // Preserve the SDK tool-search markers while providing the same bound
      // result shape for the Host effect executor.
      execute: async ({ query }: { query: string }) => {
        const names = deferred.length ? await search({ query, tools: availableTools }) : [];
        const byAvailableName = new Map(availableTools.map((candidate) => [candidate.name, candidate]));
        return {
          tools: [...new Set(names)]
            .flatMap((name) => {
              const candidate = byAvailableName.get(name);
              return candidate ? [candidate] : [];
            })
            .slice(0, DEFAULT_TOOL_SEARCH_LIMIT),
        };
      },
    },
    exposure: "direct-model-only",
    policy,
    planning: { summary: "Discover optional tools by name or description." },
    availability: "available",
  };
}
