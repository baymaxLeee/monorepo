import { listAgentPlugins, listApps, listSkills } from "@repo/api/admin";
import { listProviders } from "@repo/api/ai-gateway";
import { queryOptions } from "@tanstack/react-query";

export const adminQueryKeys = {
  all: ["admin"] as const,
  apps: ["admin", "apps"] as const,
  plugins: ["admin", "plugins"] as const,
  providers: ["admin", "providers"] as const,
  skills: ["admin", "skills"] as const,
};

export const adminQueries = {
  apps: () =>
    queryOptions({
      queryKey: adminQueryKeys.apps,
      queryFn: ({ signal }) => listApps({ signal, skipErrorNotify: true }),
    }),
  plugins: () =>
    queryOptions({
      queryKey: adminQueryKeys.plugins,
      queryFn: ({ signal }) => listAgentPlugins({ signal, skipErrorNotify: true }),
    }),
  providers: () =>
    queryOptions({
      queryKey: adminQueryKeys.providers,
      queryFn: ({ signal }) => listProviders({ signal, skipErrorNotify: true }),
    }),
  skills: () =>
    queryOptions({
      queryKey: adminQueryKeys.skills,
      queryFn: ({ signal }) => listSkills({ signal, skipErrorNotify: true }),
    }),
};
