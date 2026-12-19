import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { availableProjects, requireWorkspaceDirectory, WorkspaceGrants } from "../src/workspace-grants";

it("keeps available projects in recency order when other project paths disappear or change", async ({
  onTestFinished,
}) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "local-projects-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const missing = join(root, "temporary", "workspace");
  const recent = join(root, "recent");
  const older = join(root, "older");
  const file = join(root, "file");
  const redirected = join(root, "redirected");
  await mkdir(recent);
  await mkdir(older);
  await writeFile(file, "");
  await symlink(older, redirected);
  const projects = [missing, recent, file, redirected, older];
  await expect(availableProjects(projects)).resolves.toEqual([recent, older]);
  await expect(requireWorkspaceDirectory(file)).rejects.toThrow("请重新选择项目");
  await expect(requireWorkspaceDirectory(missing)).rejects.toThrow("请重新选择项目");
  await mkdir(missing, { recursive: true });
  await expect(availableProjects(projects)).resolves.toEqual([missing, recent, older]);
});

describe("WorkspaceGrants", () => {
  it("accepts existing projects without consuming their authorization", () => {
    const grants = new WorkspaceGrants();
    expect(grants.authorize("/project", "/project", ["/project"])).toBe(true);
    expect(grants.authorize("/project", "/project", ["/project"])).toBe(true);
  });

  it("rejects a redirected historical path even when the target has its own history", () => {
    const grants = new WorkspaceGrants();
    expect(grants.authorize("/project", "/other", ["/project", "/other"])).toBe(false);
    expect(grants.authorize("/alias", "/other", ["/other"])).toBe(true);
  });

  it("accepts a native selection once and rejects arbitrary paths", () => {
    const grants = new WorkspaceGrants();
    grants.grant("/selected");
    expect(grants.authorize("/alias", "/selected", [])).toBe(true);
    expect(grants.authorize("/alias", "/selected", [])).toBe(false);
    expect(grants.authorize("/arbitrary", "/arbitrary", [])).toBe(false);
  });

  it("revokes pending selections when the identity changes", () => {
    const grants = new WorkspaceGrants();
    grants.grant("/selected");
    grants.clear();
    expect(grants.authorize("/selected", "/selected", [])).toBe(false);
  });
});
