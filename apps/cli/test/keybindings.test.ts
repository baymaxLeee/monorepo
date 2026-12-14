import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { KeybindingsManager } from "../src/core/keybindings.ts";

describe("KeybindingsManager file loading", () => {
  it("reports a parse error in keybindings.json and falls back to defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "baymax-keybindings-"));
    try {
      const path = join(dir, "keybindings.json");
      writeFileSync(path, '{"app.exit": ["ctrl+q"],}\n');
      const manager = KeybindingsManager.create(dir);
      expect(manager.getLoadError()).toMatch(`Invalid keybindings file ${path}: `);
      expect(manager.getKeys("app.exit")).toEqual(["ctrl+d"]);

      writeFileSync(path, '{"app.exit": ["ctrl+q"]}\n');
      manager.reload();
      expect(manager.getLoadError()).toBeUndefined();
      expect(manager.getKeys("app.exit")).toEqual(["ctrl+q"]);

      writeFileSync(path, "[]\n");
      manager.reload();
      expect(manager.getLoadError()).toBe(`Invalid keybindings file ${path}: expected a JSON object`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("uses canonical bindings, accepts a BOM and rejects malformed chords without losing the other actions", () => {
  const dir = mkdtempSync(join(tmpdir(), "baymax-keybindings-"));
  try {
    writeFileSync(
      join(dir, "keybindings.json"),
      "\uFEFF" +
        JSON.stringify({
          "app.interrupt": "ctrl+ctrl+e",
          "app.session.resume": ["ctrl+r", "alt+r"],
          "app.suspend": [],
          "tui.editor.historyPrevious": "ctrl+p",
          "tui.input.submit": ["enter", "not-a-key"],
        }),
    );
    const manager = KeybindingsManager.create(dir);
    expect(manager.getKeys("app.interrupt")).toEqual(["escape"]);
    expect(manager.getKeys("app.session.resume")).toEqual(["ctrl+r", "alt+r"]);
    expect(manager.getKeys("app.suspend")).toEqual([]);
    expect(manager.getKeys("tui.editor.historyPrevious")).toEqual(["ctrl+p"]);
    expect(manager.getKeys("tui.input.submit")).toEqual(["enter"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
