import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { experimental_getToolCaller as getToolCaller } from "@ai-sdk/provider-utils";
import type { ToolSet } from "ai";

import type { SessionView } from "../protocol/session-projection/tables.js";
import { manifestsToTools, transformToolPreservingCaller } from "./core/manifest.js";
import type { AgentToolManifest, ToolExposure } from "./core/types.js";
import { createToolSearchManifest } from "./discovery/tool-search.js";
import { createInteractionToolManifests } from "./interaction/ask-user.js";

/** Pure derivation from committed history at the current sampling boundary. */
export type ContextHint = (
  view: SessionView,
  turnId: string,
  before: number,
) => LanguageModelV4Prompt[number] | undefined;
export interface ToolRoutingOptions {
  /** Host projection of tools from committed history, including historical issuance cutoffs. */
  catalogAt?: (view: SessionView, before: number) => AgentToolRouter;
  mode?: ToolRoutingMode;
  contextHints?: readonly ContextHint[];
}
export type ToolRoutingMode = "direct" | "code-mode" | "code-mode-only";

const DIRECT_EXPOSURES = new Set<ToolExposure>(["direct", "direct-model-only"]);
const DEFERRED_EXPOSURES = new Set<ToolExposure>(["deferred", "deferred-model-only"]);
const CODE_MODE_EXPOSURES = new Set<ToolExposure>(["direct", "deferred", "code-mode-only"]);

function exposeDefinition(manifest: AgentToolManifest): AgentToolManifest {
  if (!manifest.tool || !DEFERRED_EXPOSURES.has(manifest.exposure)) return manifest;
  return {
    ...manifest,
    tool: transformToolPreservingCaller(manifest.tool, (definition) => ({ ...definition, deferLoading: true })),
  };
}

function directCaller(exposure: ToolExposure): boolean {
  return DIRECT_EXPOSURES.has(exposure) || DEFERRED_EXPOSURES.has(exposure);
}

/** Mutable registration phase. Finalization consumes a snapshot so hosts cannot
 * change the catalog after a Turn starts. */
export class AgentToolRegistry {
  readonly #entries = new Map<string, AgentToolManifest>();

  constructor() {
    this.registerAll(createInteractionToolManifests());
  }

  register(manifest: AgentToolManifest): void {
    if (manifest.name === "tool_search" || this.#entries.has(manifest.name))
      throw new Error(`duplicate agent tool ${manifest.name}`);
    this.#entries.set(manifest.name, manifest);
  }

  registerAll(manifests: readonly AgentToolManifest[]): void {
    for (const manifest of manifests) this.register(manifest);
  }

  finalize(options: ToolRoutingOptions = {}): AgentToolRouter {
    return new AgentToolRouter([...this.#entries.values()], options);
  }
}

function exposureForMode(manifest: AgentToolManifest, mode: ToolRoutingMode): ToolExposure {
  if (mode !== "code-mode-only") return manifest.exposure;
  if (manifest.exposure === "direct") {
    return manifest.policy.callableByCodeMode ? "code-mode-only" : "direct-model-only";
  }
  return manifest.exposure;
}

/** Immutable execution and model-exposure plan for one Turn. */
export class AgentToolRouter {
  readonly manifests: AgentToolManifest[];
  readonly tools: ToolSet;
  readonly contextHints?: readonly ContextHint[];
  readonly catalogAt?: ToolRoutingOptions["catalogAt"];
  readonly activeTools: string[];
  readonly toolOrder: string[];
  readonly toolSources: Map<string, AgentToolManifest["policy"]["source"]>;

  constructor(input: readonly AgentToolManifest[], options: ToolRoutingOptions = {}) {
    this.contextHints = options.contextHints;
    this.catalogAt = options.catalogAt;
    const mode = options.mode ?? "code-mode";
    const available = input
      .filter((manifest) => manifest.tool && manifest.availability === "available")
      .map((manifest) => ({ ...manifest, exposure: exposureForMode(manifest, mode) }));
    const searchable = available.filter((manifest) => DEFERRED_EXPOSURES.has(manifest.exposure));
    const withSearch = [
      ...available,
      createToolSearchManifest(
        searchable,
        available.filter((m) => m.discoveredInputSchema),
      ),
    ];
    this.manifests = withSearch.map(exposeDefinition);
    this.tools = manifestsToTools(this.manifests);
    this.activeTools = this.manifests.filter(({ exposure }) => directCaller(exposure)).map(({ name }) => name);
    this.toolOrder = this.activeTools;
    this.toolSources = new Map(this.manifests.map(({ name, policy }) => [name, policy.source]));
    const eligible: ToolSet = {};
    for (const { name, exposure, policy } of this.manifests) {
      if (
        policy.callableByCodeMode &&
        (policy.effect !== "read" || policy.execution !== "inline" || policy.trust !== "open-world")
      ) {
        throw new Error(`Code Mode tool ${name} must be an inline, open-world read`);
      }
      if (policy.callableByCodeMode && CODE_MODE_EXPOSURES.has(exposure)) eligible[name] = this.tools[name]!;
    }
    for (const { name, policy } of this.manifests) {
      if (policy.source !== "builtin" || !policy.codeModeCaller) continue;
      const caller = getToolCaller(this.tools[name]!);
      if (caller?.type !== "local") throw new Error("Missing local Code Mode caller: " + name);
      this.tools[name] = caller.bind(eligible);
    }
  }
}
