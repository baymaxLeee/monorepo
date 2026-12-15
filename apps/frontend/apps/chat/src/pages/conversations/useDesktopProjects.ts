import { getErrorMessage } from "@repo/shared";
import type { DesktopBridge } from "@repo/shared/desktop";
import { useCallback, useEffect, useState } from "react";

import { useLocalProjects } from "../../hooks/localHistoryQueries";

export function useDesktopProjects(bridge: DesktopBridge | null, onError: (message: string | null) => void) {
  const { data: projects, error } = useLocalProjects(bridge);
  const [pickedProjects, setPickedProjects] = useState<string[]>([]);
  const [project, setProject] = useState<string | null>(null);
  const [selectingProject, setSelectingProject] = useState(false);

  useEffect(() => {
    if (bridge && projects?.length) setProject((current) => current ?? projects[0] ?? null);
  }, [bridge, projects]);

  const createProject = useCallback(async () => {
    if (!bridge || selectingProject) return;
    setSelectingProject(true);
    onError(null);
    try {
      const selected = await bridge.selectWorkspace();
      if (!selected) return;
      setPickedProjects((current) => [selected, ...current.filter((item) => item !== selected)]);
      setProject(selected);
    } catch (cause) {
      onError(getErrorMessage(cause));
    } finally {
      setSelectingProject(false);
    }
  }, [bridge, onError, selectingProject]);

  return {
    projects: [...new Set([...pickedProjects, ...(projects ?? [])])],
    project,
    setProject,
    selectingProject,
    createProject,
    projectError: bridge && error ? getErrorMessage(error) : null,
  };
}
