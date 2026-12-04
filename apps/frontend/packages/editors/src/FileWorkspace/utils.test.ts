import { expect, test } from "vitest";

import { ChangeAction, type FileNode } from "./interface";
import { applyFileChange, diffTree } from "./utils";

test("advances the baseline only to confirmed content when editing continues during save", () => {
  const original: FileNode[] = [{ id: "file", name: "SKILL.md", type: "file", content: "original" }];
  const saving: FileNode[] = [{ id: "file", name: "SKILL.md", type: "file", content: "saving" }];
  const latest: FileNode[] = [{ id: "file", name: "SKILL.md", type: "file", content: "latest" }];
  const [change] = diffTree(original, saving);

  const confirmed = applyFileChange(original, change!);

  expect(diffTree(confirmed, latest)).toEqual([{ action: ChangeAction.UPDATE, id: "file", content: "latest" }]);
});

test("keeps unconfirmed changes dirty after a partial multi-change save", () => {
  const original: FileNode[] = [
    { id: "first", name: "first.md", type: "file", content: "before" },
    { id: "second", name: "second.md", type: "file", content: "before" },
  ];
  const latest: FileNode[] = [
    { id: "first", name: "first.md", type: "file", content: "after" },
    { id: "second", name: "second.md", type: "file", content: "after" },
  ];
  const changes = diffTree(original, latest);

  const oneConfirmed = applyFileChange(original, changes[0]!);

  expect(diffTree(oneConfirmed, latest)).toEqual([changes[1]]);
});
