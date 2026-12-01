const root = ["local-threads"] as const;

export const localThreadQueries = {
  root,
  list: [...root, "list"] as const,
  project: (workspace: string) => [...root, "project", workspace] as const,
};
