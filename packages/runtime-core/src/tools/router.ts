import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { ToolSet } from "ai";

import type { SessionView } from "../protocol/session-projection/tables.js";
import { manifestsToTools } from "./core/manifest.js";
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
  contextHints?: readonly ContextHint[];
}

const DIRECT_EXPOSURES = new Set<ToolExposure>(["direct", "direct-model-only"]);
const DEFERRED_EXPOSURES = new Set<ToolExposure>(["deferred", "deferred-model-only"]);

function exposeDefinition(manifest: AgentToolManifest): AgentToolManifest {
  if (!manifest.tool || !DEFERRED_EXPOSURES.has(manifest.exposure)) return manifest;
  return {
    ...manifest,
    tool: { ...manifest.tool, deferLoading: true },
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
    const available = input.filter((manifest) => manifest.tool && manifest.availability === "available");
    const searchable = available.filter((manifest) => DEFERRED_EXPOSURES.has(manifest.exposure));
    this.manifests = [...available, createToolSearchManifest(searchable)].map(exposeDefinition);
    this.tools = manifestsToTools(this.manifests);
    this.activeTools = this.manifests.filter(({ exposure }) => directCaller(exposure)).map(({ name }) => name);
    this.toolOrder = this.activeTools;
    this.toolSources = new Map(this.manifests.map(({ name, policy }) => [name, policy.source]));
    for (const { name, policy, exposure } of this.manifests) {
      if (exposure === "code-mode-only" && !policy.callableByCodeMode)
        throw new Error("Unreachable program tool: " + name);
      if (
        policy.callableByCodeMode &&
        (policy.uiKind ||
          policy.streaming ||
          policy.execution !== "inline" ||
          policy.trust !== "open-world" ||
          policy.codeModeCaller ||
          (policy.source !== "extension" && policy.effect !== "read"))
      ) {
        throw new Error("Unsafe Code Mode tool: " + name);
      }
    }
  }
}
