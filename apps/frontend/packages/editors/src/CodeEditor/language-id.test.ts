import { expect, test } from "vitest";

import { getCodexLanguageId } from "./language-id";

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
] as const)("maps %s to the Codex language ID %s", (filePath, languageId) => {
  expect(getCodexLanguageId(filePath)).toBe(languageId);
});

test("returns null for file types outside the Codex file editor registry", () => {
  expect(getCodexLanguageId("archive.unknown")).toBeNull();
});
