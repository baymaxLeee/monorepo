import type { ResolvedPluginSet } from "@repo/agent-plugins";
import {
  buildAgentToolRouter,
  type MemoryBinding,
  type AgentToolManifest,
  createAgentToolManifests,
  createPlanningToolManifests,
  createCodeModeManifest,
  type AgentToolPort,
} from "@repo/runtime-core";
import type { FlexibleSchema } from "ai";

import {
  CODE_MODE_WEB_BATCH_EXAMPLE,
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
  memory?: MemoryBinding;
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
  const common = [
    webSearchManifest,
    webFetchManifest,
    ...createPlanningToolManifests(),
    ...createAgentToolManifests({
      port: delegation,
      ...(contextSchema ? { contextSchema } : {}),
    }),
  ];
  const assemble = (selection?: Pick<ResolvedPluginSet, "programs">) => [
    ...common,
    createCodeModeManifest([CODE_MODE_WEB_BATCH_EXAMPLE], selection?.programs),
  ];
  const manifests = assemble(plugins);
  return {
    manifests,
    skills: plugins?.skills ?? [],
    extensionInstructions: plugins?.instructions,
    buildRouter(host: readonly AgentToolManifest[]) {
      const base = [...manifests, ...host];
      const routers = new Map<string, ReturnType<typeof buildAgentToolRouter>>();
      const project = plugins?.project;
      return buildAgentToolRouter([...base, ...(plugins?.manifests ?? [])], {
        memory,
        ...(project && {
          catalogAt(view, before) {
            const selection = project(view, before);
            let router = routers.get(selection.key);
            if (!router) {
              router = buildAgentToolRouter([...assemble(selection), ...host, ...selection.manifests], { memory });
              routers.set(selection.key, router);
            }
            return router;
          },
        }),
      });
    },
  };
}
