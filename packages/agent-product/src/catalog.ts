import type { ResolvedPluginSet } from "@repo/agent-plugins";
import { createMediaToolManifests, type MediaToolPort } from "@repo/agent-plugins/media";
import {
  buildAgentToolRouter,
  type MemoryBinding,
  type AgentToolManifest,
  createAgentToolManifests,
  createPlanningToolManifests,
  type AgentToolPort,
} from "@repo/runtime-core";
import type { FlexibleSchema } from "ai";

import {
  createWebFetchManifest,
  createWebSearchManifest,
  type WebSearchInput,
  type WebSearchOutput,
} from "./research/web.js";
import workflow from "./tools/workflow.js";

export interface ProductToolBindings<CONTEXT extends Record<string, unknown>, MEDIA extends Record<string, unknown>> {
  media?: { port: MediaToolPort<MEDIA>; contextSchema?: FlexibleSchema<MEDIA> };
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
export function createProductTools<
  CONTEXT extends Record<string, unknown> = Record<string, never>,
  MEDIA extends Record<string, unknown> = Record<string, never>,
>({ media, resources, delegation, contextSchema, webSearch, memory, plugins }: ProductToolBindings<CONTEXT, MEDIA>) {
  const webSearchManifest = createWebSearchManifest(webSearch);
  const webFetchManifest = createWebFetchManifest(resources);
  const manifests = [
    webSearchManifest,
    webFetchManifest,
    ...createPlanningToolManifests(),
    ...createAgentToolManifests({
      port: delegation,
      ...(contextSchema ? { contextSchema } : {}),
    }),
    workflow,
    ...(media ? createMediaToolManifests(media.port, { contextSchema: media.contextSchema }) : []),
  ];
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
              router = buildAgentToolRouter([...base, ...selection.manifests], { memory });
              routers.set(selection.key, router);
            }
            return router;
          },
        }),
      });
    },
  };
}
