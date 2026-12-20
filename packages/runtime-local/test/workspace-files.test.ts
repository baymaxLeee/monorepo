import { expect, it } from "vitest";

import { localWorkspaceFile } from "../src/runtime/workspace-files";

it("publishes only committed workspace files and reuses identity across revisions", () => {
  const revision = { root: "/workspace", path: "/workspace/report.md", sha256: "b".repeat(64), updated: false };
  for (const path of ["report.md", "/workspace", "/workspace-other/report.md", "/workspace/../outside.md"]) {
    expect(localWorkspaceFile({ ...revision, path })).toBeUndefined();
  }
  expect(localWorkspaceFile({ ...revision, sha256: "invalid" })).toBeUndefined();
  const file = localWorkspaceFile(revision);
  expect(file).toEqual({
    file_id: expect.stringMatching(/^[a-f0-9]{32}$/),
    workspace_path: "report.md",
    filename: "report.md",
    title: "report.md",
    media_type: "text/markdown",
    updated: false,
    etag: '"' + "b".repeat(32) + '"',
  });
  const updated = localWorkspaceFile({ ...revision, sha256: "c".repeat(64), updated: true });
  expect(updated).toEqual({ ...file, updated: true, etag: '"' + "c".repeat(32) + '"' });
});
