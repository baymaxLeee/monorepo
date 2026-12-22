import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";

import { canonicalDigest } from "@repo/runtime-core";

export type WorkspaceDirectory = Awaited<ReturnType<typeof bindWorkspaceDirectory>>;

/** Pin the physical directory once for the sandbox, its host tools and Turn recovery. */
export async function bindWorkspaceDirectory(root: string) {
  const { dev, ino } = await stat(root, { bigint: true });
  if ((await realpath(root)) !== root) throw new Error("工作目录授权已变化，请重新选择目录");
  return Object.freeze({
    root,
    digest: canonicalDigest({ root, dev: String(dev), ino: String(ino) }),
    async verify() {
      const current = await stat(root, { bigint: true });
      if (current.dev !== dev || current.ino !== ino || (await realpath(root)) !== root)
        throw new Error("工作目录已被移动或替换，请重新授权");
    },
  });
}

async function workspaceDirectory(path: string) {
  try {
    const directory = await realpath(path);
    if (!(await stat(directory)).isDirectory()) return null;
    await access(directory, constants.R_OK | constants.X_OK);
    return directory;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return null;
    throw error;
  }
}

export async function availableProjects(projects: string[]) {
  const directories = await Promise.all(projects.map(workspaceDirectory));
  // History stores physical paths. A symlink to another project cannot replace one.
  return projects.filter((path, index) => directories[index] === path);
}

export async function requireWorkspaceDirectory(path: string) {
  const directory = await workspaceDirectory(path);
  if (!directory) throw new Error("项目目录不存在或无法访问，请重新选择项目");
  return directory;
}

export class WorkspaceGrants {
  readonly #pending = new Set<string>();

  clear() {
    this.#pending.clear();
  }

  grant(workspace: string) {
    this.#pending.add(workspace);
  }

  authorize(requested: string, canonical: string, projects: string[]) {
    const redirected = requested !== canonical && projects.includes(requested);
    if (!redirected && projects.includes(canonical)) return true;
    return this.#pending.delete(canonical);
  }
}
