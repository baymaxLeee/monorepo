import type { DesktopBridge } from "@repo/shared/desktop";
import { skipToken, useQuery } from "@tanstack/react-query";

const root = ["local-sessions"] as const;

export const localSessionQueries = {
  root,
  list: [...root, "list"] as const,
  project: (workspace: string) => [...root, "project", workspace] as const,
};

export function useDesktopInfo(bridge: DesktopBridge | null) {
  return useQuery({
    queryKey: ["desktop-info"],
    queryFn: bridge ? () => bridge.info() : skipToken,
    staleTime: Infinity,
    retry: false,
  });
}

export const localProjectsKey = ["local-projects"] as const;

export function useLocalProjects(bridge: DesktopBridge | null) {
  return useQuery({
    queryKey: localProjectsKey,
    queryFn: bridge ? () => bridge.listProjects() : skipToken,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
}
