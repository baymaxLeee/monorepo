import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPluginSnapshot, toPersistedTurnPluginSnapshot, validateResolvedSnapshot } from "@repo/agent-plugins";
import { localCatalog } from "@repo/agent-product/local";
import { assertBrowserContract, loadTestPlugins } from "@repo/agent-product/testing";
import { expect, it, vi } from "vitest";

import { LocalBrowserSandbox } from "../src/runtime/browser";
import { defaultLocalPlugins, resolveLocalPlugins } from "../src/runtime/local-plugins";
import { mountLocalPlugins } from "../src/runtime/plugin-ports";
import { sessionCommand } from "../src/session-commands";
import { bindWorkspaceDirectory } from "../src/workspace-grants";

const signal = new AbortController().signal;

it("registers browser tools and the inspection skill offline, without reading user installations", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  try {
    const snapshot = await resolveLocalPlugins(null, defaultLocalPlugins, signal);
    validateResolvedSnapshot(snapshot);
    expect(snapshot.plugins.map((p) => p.manifest.id)).toEqual([
      "browser@builtin",
      "doubaowork-i18n@builtin",
      "desktop@builtin",
    ]);
    expect(snapshot.connectionGrants).toEqual([]);
    const sandbox = new LocalBrowserSandbox({
      binary: "unavailable",
      supervisor: "unavailable",
      workspace: "/tmp",
      controlDirectories: [],
    });
    const start = vi.spyOn(sandbox, "start");
    const extensions = localCatalog.mount(snapshot, {
      browser: sandbox,
      desktop: { start, publishScreenshot: vi.fn() },
    });
    await assertBrowserContract(snapshot, { signal, extensions });
    const set = await loadTestPlugins(snapshot, { signal, extensions });
    try {
      const visible = set.manifests.filter((m) => m.exposure !== "code-mode-only").map((m) => m.name);
      const discovery = ["load_plugin", "load_skill"];
      if (extensions.some(({ inventory }) => inventory.skills.some((skill) => skill.resources.length > 0))) {
        discovery.push("read_skill_file");
      }
      expect(visible.sort()).toEqual([...discovery, ...extensions.flatMap((entry) => entry.toolNames)].sort());
      expect(set.manifests.filter((m) => m.policy.callableByCodeMode).map((m) => m.name)).toEqual(
        expect.arrayContaining(["browser__locate", "desktop__status"]),
      );
      const runProgram = async (input: object) =>
        set.workflow.tool!.execute!(input as never, { toolCallId: "desktop", context: undefined, messages: [] });
      await expect(runProgram({ js: 'return "ready"' })).resolves.toMatchObject({
        status: "completed",
        data: { result: "ready", steps: [] },
      });
      await expect(runProgram({ js: "return 1", options: { demonstrate: true } })).resolves.toMatchObject({
        status: "failed",
      });
      for (const js of [
        "await tools.desktop__clipboard_get()",
        "await tools.desktop__screenshot()",
        "await tools.desktop__click({})",
        "await tools.desktop__inspect_view()",
        "await tools.desktop__sequence({buttons:[]})",
      ])
        await expect(runProgram({ js })).resolves.toMatchObject({ status: "failed" });
      const mac = set.manifests.filter((tool) => tool.name.startsWith("desktop__"));
      expect(mac).toHaveLength(45);
      expect(mac.find((m) => m.name === "desktop__sequence")?.policy.pluginApprovalKey?.session).toBe(false);
      expect(mac.filter((t) => t.policy.effect === "read").map((t) => t.name)).toEqual(["desktop__status"]);
      expect(mac.filter((t) => t.name !== "desktop__status").every((t) => t.policy.effect === "unknown")).toBe(true);
      expect(set.instructions?.join(" ")).toContain("desktop__launch");
      expect(set.manifests.map((t) => t.name)).toEqual(
        expect.arrayContaining([
          "browser__open",
          "browser__open_isolated",
          "browser__click",
          "browser__snapshot",
          "browser__screenshot",
        ]),
      );
      expect(set.instructions?.join(" ")).toContain("browser__open");
      expect(set.skills[0]?.name).toBe("doubaowork-i18n@builtin:i18n-inspect");
      const publish = set.manifests.find((t) => t.name === "doubaowork-i18n__publish_report");
      expect(publish?.policy).toMatchObject({ effect: "write", pluginApprovalKey: { session: false } });
      expect(publish?.policy.callableByCodeMode).toBeUndefined();
      const load = set.manifests.find((item) => item.name === "load_skill")!.tool!;
      const skill = JSON.stringify(
        await load.execute!({ name: set.skills[0]!.name } as never, {
          toolCallId: "read",
          messages: [],
          context: undefined,
        }),
      );
      expect(skill).toContain("ask_user");
      expect(skill).toContain("browser__snapshot");
      expect(skill).toContain("workflow");
      expect(start).not.toHaveBeenCalled();
    } finally {
      await set.dispose();
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it("refuses releases without a matching compiled extension", async () => {
  const snapshot = await defaultLocalPlugins(signal);
  await expect(loadTestPlugins(snapshot, { signal })).rejects.toThrow(/Missing or changed/);
});

it("keeps the frozen release on resume and rejects a changed release", async () => {
  const snapshot = await defaultLocalPlugins(signal);
  const frozen = toPersistedTurnPluginSnapshot(snapshot);
  expect(await resolveLocalPlugins(frozen, defaultLocalPlugins, signal)).toEqual(snapshot);
  await expect(resolveLocalPlugins({ ...frozen, plugins: [] }, defaultLocalPlugins, signal)).rejects.toThrow("digest");
  const empty = await resolveLocalPlugins(
    toPersistedTurnPluginSnapshot(createPluginSnapshot([])),
    defaultLocalPlugins,
    signal,
  );
  expect(empty.plugins).toEqual([]);
  const changed = structuredClone(frozen);
  changed.plugins[0].manifest.version = "different";
  await expect(resolveLocalPlugins(changed, defaultLocalPlugins, signal)).rejects.toThrow("digest");
  const other = createPluginSnapshot(changed.plugins);
  await expect(resolveLocalPlugins(other, defaultLocalPlugins, signal)).rejects.toThrow("已变更");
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

it("the report tool checks the authorized directory before staging a report", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "local-report-")));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const target = join(workspace, "reports/i18n-2026-12-21-test.md");
  const outside = join(root, "private");
  await mkdir(join(workspace, "reports"), { recursive: true });
  const directory = await bindWorkspaceDirectory(workspace);
  const snapshot = await defaultLocalPlugins(signal);
  const extensions = mountLocalPlugins(
    snapshot,
    "test",
    {
      supervisor: "unavailable",
      fileWorker: join(root, "file-worker.cjs"),
      controlDirectories: [],
      emit: vi.fn(),
    },
    directory,
  );
  const loaded = await loadTestPlugins(snapshot, { extensions, signal });
  try {
    await writeFile(outside, "Private file");
    const tool = loaded.manifests.find((m) => m.name === "doubaowork-i18n__publish_report")!.tool!;
    const publish = async () =>
      JSON.stringify(
        await tool.execute!({ date: "2026-12-21", environment: "test" } as never, {
          toolCallId: "report",
          messages: [],
          context: undefined,
        }),
      );
    await symlink(outside, target);
    expect(await publish()).toContain("Invalid report source");
    await rm(target);
    await link(outside, target);
    expect(await publish()).toContain("Invalid report file");
    await rm(target);
    await writeFile(target, "No P0 or P1");
    expect(await publish()).toContain("Feishu wiki +node-get failed");
    expect((await bindWorkspaceDirectory(workspace)).digest).toBe(directory.digest);
    await rename(workspace, join(root, "original"));
    await mkdir(join(workspace, "reports"), { recursive: true });
    await writeFile(target, "Unrelated report");
    expect((await bindWorkspaceDirectory(workspace)).digest).not.toBe(directory.digest);
    expect(await publish()).toContain("移动或替换");
    await rename(workspace, join(root, "replacement"));
    await symlink(join(root, "replacement"), workspace);
    expect(await publish()).toContain("移动或替换");
  } finally {
    await loaded.dispose();
  }
});
