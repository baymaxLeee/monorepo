import { asSchema, type ToolSet } from "ai";

import { resolveAgentInstructionRole } from "../../context/instructions/multi-agent.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { callTurn, conversation, openingDelivery } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { attachPlanningGuidance } from "./manifest.js";
import type { AgentToolRouter } from "./registry.js";

function discoveredTools(view: SessionView, before: number): string[] {
  const turns = new Set(conversation(view).map((turn) => turn.turnId));
  const discoveries: { position: number; index: number; output: unknown }[] = [];
  for (const turnId of turns) {
    const initial = openingDelivery(view, turnId);
    if (!initial || initial.introducedAt >= before) continue;
    for (const message of initial.history ?? []) {
      if (message.role !== "assistant") continue;
      for (const part of message.parts ?? []) {
        if (part.type === "tool" && part.name === "tool_search" && part.error === undefined)
          discoveries.push({ position: initial.introducedAt, index: initial.introducedIndex, output: part.output });
      }
    }
  }
  for (const call of Object.values(view.calls)) {
    if (
      call.capability.name === "tool_search" &&
      call.outcome === "completed" &&
      call.closedAt !== undefined &&
      call.closedAt < before &&
      turns.has(callTurn(view, call) ?? "")
    ) {
      discoveries.push({ position: call.closedAt, index: call.closedIndex!, output: call.output });
    }
  }
  const names = new Set<string>();
  for (const { output } of discoveries.sort((a, b) => a.position - b.position || a.index - b.index)) {
    if (!output || typeof output !== "object" || !("tools" in output) || !Array.isArray(output.tools)) continue;
    for (const entry of output.tools) if (entry && typeof entry.name === "string") names.add(entry.name);
  }
  return [...names];
}

/** Freeze the schema surface for one sampling request from the committed Session view. */
export async function projectModelCatalog(
  catalog: Pick<AgentToolRouter, "tools" | "toolOrder" | "manifests">,
  view: SessionView,
  before = view.position,
) {
  const discovered = discoveredTools(view, before);
  const rootCapabilitiesRestricted = resolveAgentInstructionRole(view) !== "root";
  const rootOnlyToolNames = catalog.manifests
    .filter((manifest) => manifest.policy.execution === "client")
    .map((manifest) => manifest.name);
  const rootOnlyTools = new Set(rootOnlyToolNames);
  const allowed = (name: string) => !rootCapabilitiesRestricted || !rootOnlyTools.has(name);
  const direct = catalog.toolOrder.filter((name) => allowed(name) && !catalog.tools[name]?.deferLoading);
  const loaded = discovered.filter(
    (name) => allowed(name) && catalog.toolOrder.includes(name) && catalog.tools[name]?.deferLoading,
  );
  const toolOrder = [...direct, ...loaded];
  const tools: ToolSet = Object.fromEntries(
    toolOrder.map((name) => {
      const { deferLoading: _deferred, ...definition } = catalog.tools[name]!;
      return [name, definition];
    }),
  );
  const contracts = await Promise.all(
    catalog.manifests
      .filter((manifest) => allowed(manifest.name))
      .map(async (manifest) => ({
        name: manifest.name,
        exposure: manifest.exposure,
        planning: manifest.planning,
        policy: manifest.policy,
        description: manifest.tool?.description,
        schema: manifest.tool && (await asSchema(manifest.tool.inputSchema).jsonSchema),
      })),
  );
  return {
    tools,
    activeTools: toolOrder,
    toolOrder,
    digest: canonicalDigest({ contracts, toolOrder }),
    rootCapabilitiesRestricted,
    rootOnlyToolNames: rootCapabilitiesRestricted ? rootOnlyToolNames : [],
  };
}

/** Reopen a complete boundary using its exact model and pending-Call catalog.
 * Remove the historical wording once no supported live Turn has its digest. */
export async function restoreTurnToolCatalog<T extends Pick<AgentToolRouter, "tools" | "toolOrder" | "manifests">>(
  catalog: T,
  view: SessionView,
  boundary: { historyRevision: number; toolCatalogDigest: string },
): Promise<T> {
  const matches = async (candidate: T) =>
    (await projectModelCatalog(candidate, view, boundary.historyRevision)).digest === boundary.toolCatalogDigest;
  if (await matches(catalog)) return catalog;

  const previousRule = "Do not delegate small, sequential, or directly solvable work.";
  const spawn = catalog.manifests.find(({ name }) => name === "spawn_agent");
  if (spawn?.tool && catalog.tools.spawn_agent) {
    const restoreDescription = (tool: ToolSet[string]) => attachPlanningGuidance(tool, { constraints: [previousRule] });
    const previous = {
      ...spawn,
      planning: { ...spawn.planning, constraints: [...(spawn.planning.constraints ?? []), previousRule] },
      tool: restoreDescription(spawn.tool),
    };
    const candidate = {
      ...catalog,
      manifests: catalog.manifests.map((manifest) => (manifest === spawn ? previous : manifest)),
      tools: { ...catalog.tools, spawn_agent: restoreDescription(catalog.tools.spawn_agent) },
    };
    if (await matches(candidate)) return candidate;
  }
  throw new Error("Turn recovery tool catalog does not match the durable boundary");
}
