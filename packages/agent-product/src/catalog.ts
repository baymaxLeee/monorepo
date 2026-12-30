import type { ResolvedPluginSet } from "@repo/agent-plugins";
import { createMediaToolManifests, type MediaToolPort } from "@repo/agent-plugins/media";
import {
  buildAgentToolRouter,
  type MemoryBinding,
  type AgentToolManifest,
  createAgentToolManifests,
  createPlanningToolManifests,
  escapeXmlText,
  xmlSection,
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
    buildRouter(host: (shellClis: readonly string[]) => readonly AgentToolManifest[]) {
      const routers = new Map<string, ReturnType<typeof buildAgentToolRouter>>();
      const project = plugins?.project;
      return buildAgentToolRouter([...manifests, ...host(plugins?.shellClis ?? []), ...(plugins?.manifests ?? [])], {
        memory,
        ...(project && {
          // A frozen opening instruction can still list a withdrawn plugin after compaction.
          contextHints: [
            (view, _turnId, before) => {
              const { unavailable } = project(view, before);
              if (!unavailable.length) return;
              const text = xmlSection(
                "runtime_context",
                escapeXmlText(unavailable.join(", ")) +
                  " unavailable for the rest of this turn. Do not reload, wait, run shell commands or delegate to retry these plugins. Continue independent work and report any gaps.",
                { type: "plugin_availability" },
              )!;
              return { role: "user", content: [{ type: "text", text }] };
            },
          ],
          catalogAt(view, before) {
            const selection = project(view, before);
            let router = routers.get(selection.key);
            if (!router) {
              router = buildAgentToolRouter([...manifests, ...host(selection.shellClis), ...selection.manifests], {
                memory,
                programInstructions: selection.programInstructions,
              });
              routers.set(selection.key, router);
            }
            return router;
          },
        }),
      });
    },
  };
}
