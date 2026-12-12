import { expect, test } from "vitest";

import { getLanguageId } from "./language-id";

test.each([
  ["src/index.js", "javascript"],
  ["src/index.jsx", "jsx"],
  ["src/index.ts", "typescript"],
  ["src/index.tsx", "tsx"],
  ["include/widget.h", "cpp"],
  ["schema.jsonc", "json"],
  ["styles.sass", "scss"],
  ["types.pyi", "python"],
  ["script.psd1", "powershell"],
  ["nested/Dockerfile", "dockerfile"],
  ["nested/Containerfile", "dockerfile"],
  ["nested/Makefile", "makefile"],
] as const)("maps %s to the language ID %s", (filePath, languageId) => {
  expect(getLanguageId(filePath)).toBe(languageId);
});

test("returns null for file types outside the file editor registry", () => {
  expect(getLanguageId("archive.unknown")).toBeNull();
});
