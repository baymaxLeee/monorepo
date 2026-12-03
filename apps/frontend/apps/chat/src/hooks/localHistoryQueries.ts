const root = ["local-sessions"] as const;

export const localSessionQueries = {
  root,
  list: [...root, "list"] as const,
  project: (workspace: string) => [...root, "project", workspace] as const,
};
