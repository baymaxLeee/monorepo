import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, it } from "vitest";

import { draftParts, fileToken, pastedPaths } from "../src/cli/file-processor.ts";
import { safeText } from "../src/core/messages.ts";

it("preserves ordered prose around a bracketed path, shell escaped paths and file URLs", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "cli-compose-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "项目 文件.txt");
  await writeFile(path, "file");
  const part = { type: "file", path };
  for (const spelling of [path, path.replaceAll(" ", "\\ "), pathToFileURL(path).href]) {
    const text =
      "比较 " +
      pastedPaths(spelling)!
        .map((path) => fileToken(path))
        .join(" ") +
      " 说明";
    expect(text).toContain("比较 @");
    expect(draftParts(text)).toEqual([{ type: "text", text: "比较 " }, part, { type: "text", text: " 说明" }]);
  }
  const other = join(root, "plain.txt");
  await writeFile(other, "other");
  const drop = pastedPaths("'" + path + "' " + pathToFileURL(other).href)!
    .map((path) => fileToken(path))
    .join(" ");
  expect(draftParts(drop.trim())).toEqual([part, { type: "text", text: " " }, { type: "file", path: other }]);
  expect(() => draftParts(Array(9).fill(drop).join(" "))).toThrow("8");
  const prose = "这是路径 " + other + " 不要读取";
  expect(pastedPaths(prose)).toBeUndefined();
  const mixed = other + " 只是路径";
  expect(pastedPaths(mixed)).toBeUndefined();
  expect(draftParts("@./README.md")).toEqual([{ type: "file", path: join(process.cwd(), "README.md") }]);
});

it("does not execute pasted commands or emit terminal overrides", () => {
  const text = "$(touch example) https://example.test/readme @user";
  expect(draftParts(text)).toEqual([{ type: "text", text }]);
  expect(safeText("\x1b[2J\u202eabc\u0007")).toBe("[2Jabc");
});
