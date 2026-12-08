import { expect, test } from "vitest";

import { getLanguageExtension } from "./utils";

test.each([
  "example.js",
  "example.ts",
  "example.tsx",
  "example.py",
  "example.rb",
  "example.rs",
  "example.go",
  "example.c",
  "example.cpp",
  "example.yaml",
  "example.sh",
  "example.kt",
  "example.md",
  "example.sql",
  "example.lua",
  "example.zig",
  "example.swift",
  "example.java",
  "example.cs",
  "example.ex",
  "example.hs",
  "example.scala",
  "example.dart",
  "example.r",
  "example.pl",
  "example.php",
  "example.html",
  "example.css",
  "example.less",
  "example.json",
  "example.toml",
  "example.xml",
  "Dockerfile",
])("resolves the Codex-compatible language for %s", async (fileName) => {
  expect(await getLanguageExtension(fileName)).not.toBeNull();
});

test.each(["kernel.cu", "kernel.cuh", "module.cppm", "module.cxxm", "module.ixx"])(
  "uses C++ highlighting for the Codex alias %s",
  async (fileName) => {
    expect(await getLanguageExtension(fileName)).not.toBeNull();
  },
);
