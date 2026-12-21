import type { FlexibleSchema } from "ai";

import type { MemoryDocumentBackend } from "../../memory/backend.js";
import { memoryTools } from "../../memory/tools.js";
import { createAgentToolManifests, type AgentToolPort } from "../delegation/agent-tools.js";
import { createPlanningToolManifests } from "../interaction/plan.js";
import { createCodeModeManifest } from "../research/code-mode.js";
import {
  createWebFetchManifest,
  createWebSearchManifest,
  type WebSearchInput,
  type WebSearchOutput,
} from "../research/web.js";
import { AgentToolRegistry } from "../router.js";
import type { ToolRoutingMode } from "../router.js";
import { resolveSkills, type SkillSource } from "../skills/loader.js";
import { withToolExposure } from "./manifest.js";
import type { AgentToolManifest } from "./types.js";

export interface PortableToolBindings<CONTEXT extends Record<string, unknown>> {
  resources: AsyncDisposableStack;
  delegation: AgentToolPort<CONTEXT>;
  contextSchema?: FlexibleSchema<CONTEXT>;
  webSearch(input: WebSearchInput, options: { abortSignal?: AbortSignal }): Promise<WebSearchOutput>;
  memory?: { backend: MemoryDocumentBackend; topics: readonly string[] };
  skillSource?: SkillSource | null;
}

/**
 * Creates the portable tool registry and binds its execution ports. Hosts append
 * only the manifests backed by their own execution environment or domain.
 */
export function createPortableToolRegistry<CONTEXT extends Record<string, unknown> = Record<string, never>>({
  resources,
  delegation,
  contextSchema,
  webSearch,
  memory,
  skillSource,
}: PortableToolBindings<CONTEXT>) {
  const webSearchManifest = createWebSearchManifest(webSearch);
  const webFetchManifest = createWebFetchManifest(resources);
  const skills = resolveSkills(skillSource);
  return {
    manifests: [
      webSearchManifest,
      webFetchManifest,
      createCodeModeManifest(),
      ...(memory ? memoryTools(memory.backend, memory.topics) : []),
      ...createPlanningToolManifests(),
      ...createAgentToolManifests({
        port: delegation,
        ...(contextSchema ? { contextSchema } : {}),
      }),
      ...skills.manifests,
    ],
    skills: skills.skills,
  };
}

/** Freeze one host's declarations into the settings consumed by the SDK loop. */
export function buildAgentToolRouter(
  builtins: AgentToolManifest[],
  plugins: AgentToolManifest[],
  options: { mode?: ToolRoutingMode } = {},
) {
  const registry = new AgentToolRegistry();
  registry.registerAll(builtins);
  for (const plugin of plugins) {
    if (plugin.policy.source === "mcp") registry.register(withToolExposure(plugin, "deferred"));
    else if (plugin.policy.source === "extension") registry.register(plugin);
    else throw new Error("Invalid plugin tool source");
  }
  return registry.finalize(options);
}
