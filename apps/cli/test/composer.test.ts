import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, it } from "vitest";

import { draftParts, pastedText } from "../src/composer";
import { safeText } from "../src/output";

it("preserves ordered prose around a bracketed path, shell escaped paths and file URLs", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "cli-compose-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "项目 文件.txt");
  await writeFile(path, "file");
  const part = { type: "file", path };
  for (const spelling of [path, path.replaceAll(" ", "\\ "), pathToFileURL(path).href]) {
    const text = "比较" + pastedText(spelling, "比较", "说明") + "说明";
    expect(await draftParts(text, true)).toEqual([
      { type: "text", text: "比较 " },
      part,
      { type: "text", text: " 说明" },
    ]);
    expect(await draftParts(text, false)).toEqual([{ type: "text", text }]);
  }
  await expect(draftParts(Array(9).fill(pathToFileURL(path).href).join(" "), true)).rejects.toThrow("8");
  expect(await draftParts("'" + path + "' 和 " + pathToFileURL(path).href, true)).toEqual([
    part,
    { type: "text", text: " 和 " },
    part,
  ]);
});

it("does not execute pasted commands or emit terminal overrides", async () => {
  const text = "$(touch example) https://example.test/readme @user";
  expect(await draftParts(text, true)).toEqual([{ type: "text", text }]);
  expect(safeText("\x1b[2J\u202eabc\u0007")).toBe("[2Jabc");
});
