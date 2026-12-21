import assert from "node:assert/strict";
import test from "node:test";

import { withExtensions } from "@repo/runtime-core";
import type { AgentToolPort, ResolvedPluginSet, ResolvedTurnPluginSnapshot } from "@repo/runtime-core";

import type { DelegationToolContext } from "../../../application/agent/tools/context.js";
import {
  browser,
  ToolCatalog,
  type HostPluginContext,
  type PluginSkillAssetLoader,
  type TurnPluginLoader,
} from "./catalog.js";

const context: HostPluginContext = {
  turnId: "turn",
  sessionId: "session",
};

const delegation = {
  spawn: async ({ taskName }) => ({ taskId: "task", childSessionId: "child", name: taskName }),
  send: async ({ target, mode }) => ({ taskId: target, status: mode === "queue" ? "queued" : "triggered" }),
  wait: async () => ({ status: "timeout", tasks: [] }),
  interrupt: async ({ target }) => ({ taskId: target, status: "interrupted" }),
  list: async () => ({ tasks: [] }),
} satisfies AgentToolPort<DelegationToolContext>;

const providers = { toolGrant: "test-grant", delegation };

const snapshot: ResolvedTurnPluginSnapshot = {
  schemaVersion: 1,
  snapshotId: "snapshot",
  snapshotDigest: `sha256:${"a".repeat(64)}`,
  plugins: [],
  connectionGrants: [],
};

function pluginSet(overrides: Partial<ResolvedPluginSet> = {}): ResolvedPluginSet {
  return {
    snapshotId: snapshot.snapshotId,
    snapshotDigest: snapshot.snapshotDigest,
    manifests: [],
    activePlugins: [],
    skills: [],
    dispose: async () => undefined,
    ...overrides,
  };
}

function loader(load: TurnPluginLoader["load"] = async () => pluginSet()): TurnPluginLoader {
  return { load };
}

void test("tool catalog exposes durable delegation and the shared sandbox workflow", async () => {
  const resolved = await new ToolCatalog(loader()).resolve(context, providers, snapshot);
  try {
    const spawn = resolved.manifests.find((manifest) => manifest.name === "spawn_agent");
    assert.equal(spawn?.policy.uiKind, "subagent");
    assert.equal(spawn?.policy.execution, "durable");
    for (const name of [
      "ask_user",
      "tool_search",
      "bash",
      "refresh_session_sources",
      "upload_artifacts",
      "spawn_agent",
      "send_message",
      "followup_task",
      "wait_agent",
      "interrupt_agent",
      "list_agents",
      "generate_images",
      "generate_video",
    ]) {
      assert.ok(resolved.activeTools.includes(name), `${name} should be active`);
    }
    assert.equal(resolved.tools.refresh_session_sources?.deferLoading, true);
    assert.equal(resolved.tools.generate_images?.deferLoading, true);
    assert.equal(resolved.tools.generate_video?.deferLoading, true);
    assert.notEqual(resolved.tools.code_mode?.deferLoading, true);
    assert.notEqual(resolved.tools.spawn_agent?.deferLoading, true);
    const searchDescription = resolved.tools.tool_search?.description;
    assert.equal(typeof searchDescription, "string");
    if (typeof searchDescription !== "string") throw new Error("tool_search must have a static description");
    assert.match(searchDescription, /generate_images/);
    assert.match(searchDescription, /generate_video/);
    const bound = resolved.tools.code_mode!;
    assert.equal(typeof bound.description, "string");
    if (typeof bound.description !== "string") throw new Error("code_mode must have a static description");
    assert.match(bound.description, /web_fetch/);
    assert.match(bound.description, /web_search/);
  } finally {
    await resolved.dispose();
  }
});

void test("core tool catalog does not install plugins outside the resolved Turn snapshot", async () => {
  let receivedSnapshot: ResolvedTurnPluginSnapshot | undefined;
  const resolved = await new ToolCatalog(
    loader(async (value) => {
      receivedSnapshot = value;
      return pluginSet();
    }),
  ).resolve(context, providers, snapshot);
  try {
    assert.equal(receivedSnapshot, snapshot);
    assert.equal(
      resolved.manifests.some((manifest) => manifest.name === "knowledge_search"),
      false,
    );
    assert.equal(
      resolved.manifests.some((manifest) => manifest.name === "get_canvas_context"),
      false,
    );
  } finally {
    await resolved.dispose();
  }
});

void test("plugin skills use the host immutable loader through progressive disclosure", async () => {
  let disposed = false;
  let loaded = 0;
  const catalog = new ToolCatalog(
    loader(async () =>
      pluginSet({
        skills: [
          {
            pluginId: "knowledge@platform",
            id: "skill",
            name: "Research",
            description: "Research workspace knowledge.",
            assetId: "asset",
            revisionId: "revision",
            sha256: "a".repeat(64),
          },
        ],
        dispose: async () => {
          disposed = true;
        },
      }),
    ),
    {
      loadBody: async (skill) => {
        loaded += 1;
        assert.equal(skill.pluginId, "knowledge@platform");
        return "# Research";
      },
    } satisfies PluginSkillAssetLoader,
  );

  const resolved = await catalog.resolve(context, providers, snapshot);
  try {
    assert.equal(loaded, 0);
    assert.deepEqual(resolved.skills, [
      { name: "knowledge@platform:Research", description: "Research workspace knowledge." },
    ]);
    const output = await resolved.tools.load_skill.execute?.({ name: "knowledge@platform:Research" }, {
      toolCallId: "load",
      messages: [],
      abortSignal: undefined,
    } as never);
    assert.equal(loaded, 1);
    assert.deepEqual(output, {
      ok: true,
      status: "completed",
      data: { name: "knowledge@platform:Research", instructions: "# Research" },
    });
  } finally {
    await resolved.dispose();
  }
  const resumed = await catalog.resolve(context, providers, snapshot, {
    activeSkillName: "knowledge@platform:Research",
    skills: [{ id: "ws", name: "Research", description: "workspace skill", loadBody: async () => "workspace" }],
  });
  try {
    assert.deepEqual(resumed.activatedSkill, { name: "knowledge@platform:Research", body: "# Research" });
    assert.equal(loaded, 2);
  } finally {
    await resumed.dispose();
  }
  assert.equal(disposed, true);
});

void test("catalog reports cleanup failures and releases each acquired resource once", async () => {
  let releases = 0;
  const catalog = new ToolCatalog(
    loader(async () =>
      pluginSet({
        dispose: async () => {
          releases++;
          throw new Error("plugin disconnect failed");
        },
      }),
    ),
  );
  const resolved = await catalog.resolve(context, providers, snapshot);
  await assert.rejects(resolved.dispose(), /plugin disconnect failed/);
  await resolved.dispose();
  assert.equal(releases, 1);
});

void test("cloud mounts the same bundled browser tools and reads the inspection skill offline", async () => {
  const mounted = browser.mount({
    async start() {
      throw new Error("Unexpected process");
    },
    async publishScreenshot() {
      throw new Error("Unexpected capture");
    },
    async uploadFiles() {
      throw new Error("Unexpected upload");
    },
  });
  const catalog = await new ToolCatalog().resolve(
    { ...context, extensions: [mounted] },
    providers,
    withExtensions(snapshot, [browser]),
  );
  try {
    assert.ok(catalog.extensionInstructions?.some((text) => text.includes("browser__open")));
    assert.equal(
      catalog.manifests.some((tool) => tool.name.startsWith("desktop__")),
      false,
    );
    assert.equal(
      catalog.extensionInstructions?.some((text) => text.includes("desktop__")),
      false,
    );
    const tools = catalog.manifests.filter((tool) => tool.policy.pluginId === "browser@builtin");
    assert.deepEqual(
      tools
        .filter((tool) => tool.exposure === "direct")
        .map((tool) => tool.name)
        .sort(),
      [
        "browser__close",
        "browser__code_mode",
        "browser__open",
        "browser__open_isolated",
        "browser__read",
        "browser__screenshot",
        "browser__snapshot",
      ],
    );
    const screenshot = tools.find((tool) => tool.name === "browser__screenshot");
    assert.equal(screenshot?.policy.uiKind, "artifact");
    assert.equal(screenshot?.policy.effect, "add");
    const program = tools.find((tool) => tool.name === "browser__code_mode");
    assert.match(String(catalog.tools.browser__code_mode?.description), /tools\.inspect_view\(input\?: .*waitForLang/u);
    assert.equal(program?.policy.effect, "unknown");
    assert.equal(program?.policy.pluginApprovalKey?.session, false);
    assert.equal(program?.policy.callableByCodeMode, undefined);
    assert.equal(tools.filter((tool) => tool.exposure === "deferred").length, 37);
    assert.equal(tools.find((tool) => tool.name === "browser__open")?.policy.effect, "unknown");
    const result = await catalog.tools.load_skill.execute?.({ name: "browser@builtin:i18n-inspect" }, {
      toolCallId: "skill",
      messages: [],
    } as never);
    assert.match(JSON.stringify(result), /browser__snapshot/);
    assert.match(JSON.stringify(result), /browser__code_mode/);
  } finally {
    await catalog.dispose();
  }
});

void test("memory tools require an owner backend and stay outside code mode", async () => {
  for (const enabled of [false, true]) {
    const memory = enabled
      ? { backend: { read: async () => null, write: async () => {} }, topics: ["Release checks"] }
      : undefined;
    const catalog = await new ToolCatalog(loader()).resolve(context, { ...providers, memory }, snapshot);
    try {
      for (const name of ["save_memory", "read_memory", "remove_memory"]) {
        assert.equal(catalog.activeTools.includes(name), enabled);
        if (enabled) assert.equal(catalog.manifests.find((m) => m.name === name)?.exposure, "direct-model-only");
        assert.doesNotMatch(String(catalog.tools.code_mode?.description), new RegExp(name));
      }
    } finally {
      await catalog.dispose();
    }
  }
});
