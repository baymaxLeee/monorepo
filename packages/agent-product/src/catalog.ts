import type { ResolvedPluginSet } from "@repo/agent-plugins";
import {
  buildAgentToolRouter,
  type AgentToolManifest,
  createAgentToolManifests,
  type AgentToolPort,
} from "@repo/runtime-core";
import type { FlexibleSchema } from "ai";

import type { MemoryDocumentBackend } from "./memory/backend.js";
import { memoryHint } from "./memory/maintenance.js";
import { memoryTools } from "./memory/tools.js";
import { createPlanningToolManifests } from "./plan.js";
import { createCodeModeManifest } from "./research/code-mode.js";
import {
  createWebFetchManifest,
  createWebSearchManifest,
  type WebSearchInput,
  type WebSearchOutput,
} from "./research/web.js";

export interface ProductToolBindings<CONTEXT extends Record<string, unknown>> {
  resources: AsyncDisposableStack;
  delegation: AgentToolPort<CONTEXT>;
  contextSchema?: FlexibleSchema<CONTEXT>;
  webSearch(input: WebSearchInput, options: { abortSignal?: AbortSignal }): Promise<WebSearchOutput>;
  memory?: { backend: MemoryDocumentBackend; topics: readonly string[] };
  plugins?: ResolvedPluginSet;
}

/**
 * Composes the shared product capabilities. Hosts append
 * only the manifests backed by their own execution environment or domain.
 */
export function createProductTools<CONTEXT extends Record<string, unknown> = Record<string, never>>({
  resources,
  delegation,
  contextSchema,
  webSearch,
  memory,
  plugins,
}: ProductToolBindings<CONTEXT>) {
  const webSearchManifest = createWebSearchManifest(webSearch);
  const webFetchManifest = createWebFetchManifest(resources);
  const manifests = [
    webSearchManifest,
    webFetchManifest,
    createCodeModeManifest(),
    ...(memory ? memoryTools(memory.backend, memory.topics) : []),
    ...createPlanningToolManifests(),
    ...createAgentToolManifests({
      port: delegation,
      ...(contextSchema ? { contextSchema } : {}),
    }),
  ];
  return {
    manifests,
    skills: plugins?.skills ?? [],
    extensionInstructions: plugins?.instructions,
    buildRouter(host: readonly AgentToolManifest[]) {
      return buildAgentToolRouter([...manifests, ...host, ...(plugins?.manifests ?? [])], {
        contextHints: memory ? [memoryHint] : [],
      });
    },
  };
}
