import { toPersistedTurnPluginSnapshot, validateResolvedSnapshot } from "@repo/runtime-core";
import { expect, it, vi } from "vitest";

import { defaultLocalPlugins, resolveLocalPlugins } from "../src/runtime/local-plugins";
import { sessionCommand } from "../src/session-commands";

const signal = new AbortController().signal;

it("registers browser tools and the inspection skill offline, without reading user installations", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  try {
    const { snapshot, bodies } = await resolveLocalPlugins(null, defaultLocalPlugins, signal);
    validateResolvedSnapshot(snapshot);
    expect(snapshot.plugins.map((p) => p.manifest.id)).toEqual(["playwright@local"]);
    const [server] = snapshot.plugins[0].manifest.mcpServers;
    expect(server.url).toBe("stdio:playwright");
    expect(server.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "browser_navigate",
        "browser_snapshot",
        "browser_click",
        "browser_take_screenshot",
        "browser_mouse_click_xy",
        "browser_mouse_wheel",
      ]),
    );
    for (const tool of server.tools) {
      const read = ["browser_snapshot", "browser_take_screenshot", "browser_find", "browser_wait_for"].includes(
        tool.name,
      );
      expect(tool.policy).toMatchObject({ effect: read ? "read" : "unknown", trust: "open-world" });
    }
    const skill = await bodies.get("playwright@local:i18n-inspect")?.loadBody();
    expect(skill).toContain("browser_tabs");
    expect(skill).toContain("ask_user");
    expect(skill).toContain("browser_snapshot");
    expect(skill).not.toMatch(/just playwright-mcp|COMER_PASS_/);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it("cannot route a bundled command through a cloud plugin or a user-provided endpoint", async () => {
  const local = await defaultLocalPlugins(signal);
  const manifest = local.plugins[0]!.manifest;
  for (const source of ["external-mcp", "system"] as const) {
    expect(() =>
      validateResolvedSnapshot({
        ...local,
        plugins: [{ manifest: { ...manifest, source }, activation: { pluginId: manifest.id } }],
      }),
    ).toThrow(/HTTP/);
  }
  for (const url of ["stdio:unexpected", "http://127.0.0.1:8931/mcp"]) {
    const unsafe = { ...manifest, mcpServers: [{ ...manifest.mcpServers[0]!, url }] };
    expect(() =>
      validateResolvedSnapshot({ ...local, plugins: [{ manifest: unsafe, activation: { pluginId: manifest.id } }] }),
    ).toThrow();
  }
});

it("keeps the frozen release on resume and rejects a changed release", async () => {
  const snapshot = await defaultLocalPlugins(signal);
  const frozen = toPersistedTurnPluginSnapshot(snapshot);
  expect((await resolveLocalPlugins(frozen, defaultLocalPlugins, signal)).snapshot).toEqual(snapshot);
  const empty = await resolveLocalPlugins({ ...frozen, plugins: [] }, defaultLocalPlugins, signal);
  expect(empty.bodies.size).toBe(0);
  expect(empty.snapshot.plugins).toEqual([]);
  const changed = structuredClone(frozen);
  changed.plugins[0].manifest.version = "different";
  await expect(resolveLocalPlugins(changed, defaultLocalPlugins, signal)).rejects.toThrow("已变更");
});

it("rejects client-supplied activations even when the list is empty", () => {
  const input = {
    workspace: "/tmp",
    providerId: "p",
    reasoningEffort: "medium",
    authorizationMode: "ask-for-approval",
  };
  expect(() => sessionCommand("create", input)).not.toThrow();
  expect(() => sessionCommand("create", { ...input, pluginActivations: [] })).toThrow();
});
