import { expect, test } from "vitest";

import { workspaceFileDisplayPath, workspaceFileRef } from "./workspace-file-path";

test.each([
  ["/workspace", "reports/demo.md", "/workspace/reports/demo.md"],
  ["/workspace/", "./demo.md", "/workspace/demo.md"],
  ["C:\\workspace", "reports/demo.md", "C:\\workspace\\reports\\demo.md"],
  ["/workspace", "/workspace/reports/demo.md", "/workspace/reports/demo.md"],
  ["C:\\workspace", "C:\\workspace\\reports\\demo.md", "C:\\workspace\\reports\\demo.md"],
  ["/workspace", "/tmp/demo.md", "/tmp/demo.md"],
  ["/workspace", "C:\\tmp\\demo.md", "C:\\tmp\\demo.md"],
  [undefined, "/private/attachments/photo.png", "/private/attachments/photo.png"],
  [undefined, "reports/demo.md", "reports/demo.md"],
])("resolves %s and %s to %s", (workspaceRoot, workspacePath, expected) => {
  expect(workspaceFileDisplayPath(workspaceRoot, workspacePath)).toBe(expected);
});

test("resolves optimistic and persisted Desktop file references", () => {
  expect(
    workspaceFileRef({
      type: "file",
      mediaType: "image/png",
      url: "/private/attachments/photo.png",
      providerMetadata: { desktop: { ref: "/private/attachments/photo.png" } },
    }),
  ).toBe("/private/attachments/photo.png");
  expect(workspaceFileRef({ type: "file", mediaType: "image/png", url: "file:///Users/test/My%20Photo.png" })).toBe(
    "/Users/test/My Photo.png",
  );
  expect(workspaceFileRef({ type: "file", mediaType: "image/png", url: "https://example.com/photo.png" })).toBe(
    undefined,
  );
});
