import { expect, test } from "vitest";

import { workspaceFileDisplayPath } from "./workspace-file-path";

test.each([
  ["/workspace", "reports/demo.md", "/workspace/reports/demo.md"],
  ["/workspace/", "./demo.md", "/workspace/demo.md"],
  ["C:\\workspace", "reports/demo.md", "C:\\workspace\\reports\\demo.md"],
  ["/workspace", "/tmp/demo.md", "/tmp/demo.md"],
  ["/workspace", "C:\\tmp\\demo.md", "C:\\tmp\\demo.md"],
  [undefined, "reports/demo.md", "reports/demo.md"],
])("resolves %s and %s to %s", (workspaceRoot, workspacePath, expected) => {
  expect(workspaceFileDisplayPath(workspaceRoot, workspacePath)).toBe(expected);
});
