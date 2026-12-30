import { asSchema, type ToolSet } from "ai";

import { resolveAgentInstructionRole } from "../../context/instructions/multi-agent.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { callTurn, conversation, openingDelivery } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { AgentToolRouter } from "../router.js";
import type { AgentToolManifest } from "./types.js";

function discoveredTools(view: SessionView, before: number, catalog: FrozenCatalog): string[] {
  const path = conversation(view);
  const turns = new Set(path.map((turn) => turn.turnId));
  const current = path.at(-1)?.turnId;
  const scoped = new Set(catalog.manifests.filter((item) => item.discoveryScope === "turn").map((item) => item.name));
  const discoveries: { position: number; index: number; turnId?: string; output: unknown }[] = [];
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
    if (call.capability.name !== "tool_search") continue;
    const turnId = callTurn(view, call);
    if (
      call.outcome === "completed" &&
      call.closedAt !== undefined &&
      call.closedAt < before &&
      turnId &&
      turns.has(turnId)
    ) {
      discoveries.push({ turnId, position: call.closedAt, index: call.closedIndex!, output: call.output });
    }
  }
  const names = new Set<string>();
  for (const { turnId, output } of discoveries.sort((a, b) => a.position - b.position || a.index - b.index)) {
    if (!output || typeof output !== "object" || !("tools" in output) || !Array.isArray(output.tools)) continue;
    for (const entry of output.tools)
      if (entry && typeof entry.name === "string" && (turnId === current || !scoped.has(entry.name)))
        names.add(entry.name);
  }
  return [...names];
}

type FrozenCatalog = Pick<AgentToolRouter, "tools" | "toolOrder" | "manifests" | "catalogAt">;

/** One physical owner shares the current schema projection across sampling, checkpointing and execution.
 * Every historical read still derives exposure from its own branch and cutoff. */
export class ModelCatalog {
  readonly #indices = new WeakMap<FrozenCatalog, Map<string, AgentToolManifest>>();
  readonly #contracts = new WeakMap<AgentToolManifest, ReturnType<typeof toolContract>>();
  #current?: { catalog: FrozenCatalog; key: string; projection: ReturnType<typeof project> };

  constructor(private readonly frozen: FrozenCatalog) {}

  #index(catalog: FrozenCatalog) {
    let index = this.#indices.get(catalog);
    if (!index) {
      index = new Map(catalog.manifests.map((item) => [item.name, item]));
      this.#indices.set(catalog, index);
    }
    return index;
  }

  manifest(name: string, view: SessionView) {
    const catalog = this.frozen.catalogAt?.(view, view.position) ?? this.frozen;
    return this.#index(catalog).get(name);
  }

  project(view: SessionView, before = view.position) {
    const catalog = this.frozen.catalogAt?.(view, before) ?? this.frozen;
    const discovered = discoveredTools(view, before, catalog);
    const role = resolveAgentInstructionRole(view);
    const key = JSON.stringify([role, discovered]);
    if (this.#current?.catalog !== catalog || this.#current.key !== key)
      this.#current = {
        catalog,
        key,
        projection: project(catalog, discovered, role !== "root", this.#contracts, this.#index(catalog)),
      };
    return this.#current.projection;
  }
}

async function toolContract(manifest: FrozenCatalog["manifests"][number]) {
  return {
    name: manifest.name,
    exposure: manifest.exposure,
    ...(manifest.discoveryScope && { discoveryScope: manifest.discoveryScope }),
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
  cache: WeakMap<AgentToolManifest, ReturnType<typeof toolContract>>,
  byName: ReadonlyMap<string, AgentToolManifest>,
) {
  const rootOnlyToolNames = catalog.manifests
    .filter((manifest) => manifest.policy.execution === "client")
    .map((manifest) => manifest.name);
  const rootOnlyTools = new Set(rootOnlyToolNames);
  const allowed = (name: string) => !rootCapabilitiesRestricted || !rootOnlyTools.has(name);
  const direct = catalog.toolOrder.filter((name) => allowed(name) && !catalog.tools[name]?.deferLoading);
  const available = new Set(catalog.toolOrder);
  const loaded = discovered.filter((name) => allowed(name) && available.has(name) && catalog.tools[name]?.deferLoading);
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
        const existing = cache.get(manifest);
        if (existing) return existing;
        const contract = toolContract(manifest);
        cache.set(manifest, contract);
        return contract;
      }),
  );
  return {
    manifests: catalog.manifests,
    byName,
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
