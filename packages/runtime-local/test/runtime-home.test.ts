import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { resolveRuntimeHome, RUNTIME_HOME_ENV, scopedSessionDirectory } from "../src/runtime-home";

const scope = "a".repeat(64);

describe("local runtime home", () => {
  it("uses one app-name-independent home and supports a CLI-compatible override", () => {
    expect(RUNTIME_HOME_ENV).toBe("COMER_HOME");
    expect(resolveRuntimeHome({}, "/Users/test")).toBe("/Users/test/.comer");
    expect(resolveRuntimeHome({ [RUNTIME_HOME_ENV]: "/state/agent" }, "/Users/test")).toBe("/state/agent");
    expect(scopedSessionDirectory("/state/agent", scope)).toBe(join("/state/agent", "sessions", scope));
  });

  it("rejects ambiguous or unsafe runtime homes and invalid identity scopes", () => {
    expect(() => resolveRuntimeHome({ [RUNTIME_HOME_ENV]: "relative" }, "/Users/test")).toThrow("绝对路径");
    expect(() => resolveRuntimeHome({ [RUNTIME_HOME_ENV]: "/" }, "/Users/test")).toThrow("根目录");
    expect(() => scopedSessionDirectory("/state/agent", "../other")).toThrow("身份分区无效");
  });
});

it.skipIf(process.platform !== "darwin")(
  "only one owner can open or recover a home even through an alias",
  async () => {
    const { mkdtemp, rm, symlink } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { holdRuntimeDirectory } = await import("../src/runtime-home");
    const home = await mkdtemp(join(tmpdir(), "runtime-owner-"));
    const alias = home + "-link";
    try {
      await symlink(home, alias);
      const release = holdRuntimeDirectory(home);
      try {
        expect(() => holdRuntimeDirectory(alias)).toThrow(/占用/);
      } finally {
        release();
        release();
      }
      holdRuntimeDirectory(alias)();
    } finally {
      await rm(alias, { force: true });
      await rm(home, { recursive: true, force: true });
    }
  },
);
