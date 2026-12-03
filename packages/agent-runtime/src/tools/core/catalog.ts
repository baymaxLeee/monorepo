import type { FlexibleSchema } from "ai";

import { createDelegationControlManifests, type DelegationControlPort } from "../delegation/task-control.js";
import { createPlanningToolManifests } from "../interaction/plan.js";
import { createUIAgentToolManifests } from "../interaction/ui-agent.js";
import { createCodeModeManifest } from "../research/code-mode.js";
import {
  createWebFetchManifest,
  createWebSearchManifest,
  type WebSearchInput,
  type WebSearchOutput,
} from "../research/web.js";
import { resolveSkills, type SkillSource } from "../skills/loader.js";
import { manifestsToTools, withToolExposure } from "./manifest.js";
import { AgentToolRegistry } from "./registry.js";
import type { ToolRoutingMode } from "./registry.js";
import type { AgentToolManifest, ToolEffectJournal } from "./types.js";

export interface PortableToolBindings<CONTEXT extends Record<string, unknown>> {
  delegation: DelegationControlPort<CONTEXT>;
  contextSchema?: FlexibleSchema<CONTEXT>;
  webSearch(input: WebSearchInput, options: { abortSignal?: AbortSignal }): Promise<WebSearchOutput>;
  skillSource?: SkillSource | null;
  uiAgent?: boolean;
}

/**
 * Creates the portable tool registry and binds its execution ports. Hosts append
 * only the manifests backed by their own execution environment or domain.
 */
export function createPortableToolRegistry<CONTEXT extends Record<string, unknown> = Record<string, never>>({
  delegation,
  contextSchema,
  webSearch,
  skillSource,
  uiAgent = false,
}: PortableToolBindings<CONTEXT>) {
  const webSearchManifest = createWebSearchManifest(webSearch);
  const webFetchManifest = createWebFetchManifest();
  const researchTools = manifestsToTools([webSearchManifest, webFetchManifest]);
  const skills = resolveSkills(skillSource);

  if (!researchTools.web_search || !researchTools.web_fetch) {
    throw new Error("portable research tools are unavailable");
  }
  return {
    manifests: [
      webSearchManifest,
      webFetchManifest,
      createCodeModeManifest(),
      ...createPlanningToolManifests(),
      ...(uiAgent ? createUIAgentToolManifests() : []),
      ...createDelegationControlManifests({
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
  options: { mode?: ToolRoutingMode; loadedTools?: readonly string[]; effectJournal?: ToolEffectJournal } = {},
) {
  const registry = new AgentToolRegistry();
  registry.registerAll(builtins);
  for (const plugin of plugins) {
    if (plugin.policy.source !== "mcp") {
      throw new Error(`agent plugin ${plugin.policy.pluginId ?? "unknown"} contributed a non-MCP tool`);
    }
    registry.register(withToolExposure(plugin, "deferred"));
  }
  return registry.finalize(options);
}
