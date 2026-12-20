import { asSchema, type ToolSet } from "ai";

import { resolveAgentInstructionRole } from "../../context/instructions/multi-agent.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { callTurn, conversation, openingDelivery } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { AgentToolRouter } from "../router.js";

function discoveredTools(view: SessionView, before: number): string[] {
  const turns = new Set(conversation(view).map((turn) => turn.turnId));
  const discoveries: { position: number; index: number; output: unknown }[] = [];
  for (const turnId of turns) {
    const initial = openingDelivery(view, turnId);
    if (!initial || initial.introducedAt >= before) continue;
    for (const message of initial.history ?? []) {
      if (message.role !== "assistant") continue;
      for (const part of message.parts) {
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

type FrozenCatalog = Pick<AgentToolRouter, "tools" | "toolOrder" | "manifests">;

/** One physical owner shares the current schema projection across sampling, checkpointing and execution.
 * Every historical read still derives exposure from its own branch and cutoff. */
export class ModelCatalog {
  readonly #byName;
  readonly #contracts = new Map<string, ReturnType<typeof toolContract>>();
  #current?: { key: string; projection: ReturnType<typeof project> };

  constructor(private readonly frozen: FrozenCatalog) {
    this.#byName = new Map(frozen.manifests.map((manifest) => [manifest.name, manifest]));
  }

  manifest(name: string) {
    return this.#byName.get(name);
  }

  project(view: SessionView, before = view.position) {
    const discovered = discoveredTools(view, before);
    const role = resolveAgentInstructionRole(view);
    const key = JSON.stringify([role, discovered]);
    if (this.#current?.key !== key)
      this.#current = { key, projection: project(this.frozen, discovered, role !== "root", this.#contracts) };
    return this.#current.projection;
  }
}

async function toolContract(manifest: FrozenCatalog["manifests"][number]) {
  return {
    name: manifest.name,
    exposure: manifest.exposure,
    planning: manifest.planning,
    policy: manifest.policy,
    description: manifest.tool?.description,
    schema: manifest.tool && (await asSchema(manifest.tool.inputSchema).jsonSchema),
  };
}

async function project(
  catalog: FrozenCatalog,
  discovered: string[],
  rootCapabilitiesRestricted: boolean,
  cache: Map<string, ReturnType<typeof toolContract>>,
) {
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
      .map((manifest) => {
        // Only the definition is frozen. Recheck visibility and order at each journal prefix.
        const existing = cache.get(manifest.name);
        if (existing) return existing;
        const contract = toolContract(manifest);
        cache.set(manifest.name, contract);
        return contract;
      }),
  );
  return {
    tools,
    activeTools: toolOrder,
    toolOrder,
    digest: canonicalDigest({
      contracts,
      toolOrder,
    }),
    rootCapabilitiesRestricted,
    rootOnlyToolNames: rootCapabilitiesRestricted ? rootOnlyToolNames : [],
  };
}
