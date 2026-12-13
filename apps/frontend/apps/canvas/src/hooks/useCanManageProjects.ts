import { usePlatformStore } from "@repo/shared/platform";

export function useCanManageProjects() {
  return usePlatformStore((state) => state.user?.activeWorkspace?.role === "workspace_admin");
}
