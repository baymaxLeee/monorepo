import assert from "node:assert/strict";
import test from "node:test";

import { asSchema } from "@ai-sdk/provider-utils";
import { createPluginSnapshot, type ResolvedPluginSet, type ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import { prepareProductInstructions } from "@repo/agent-product";
import { browser, cloudCatalog } from "@repo/agent-product/cloud";
import { pluginReceipt } from "@repo/agent-product/testing";
import type { AgentToolPort } from "@repo/runtime-core";

import type { DelegationToolContext } from "../../../application/agent/tools/context.js";
import { createCloudPlugins } from "../../clients/plugin-capabilities.js";
import { ToolCatalog, type HostPluginContext, type TurnPluginLoader } from "./catalog.js";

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

const snapshot = createPluginSnapshot([]);

function pluginSet(overrides: Partial<ResolvedPluginSet> = {}): ResolvedPluginSet {
  return {
    snapshotId: snapshot.snapshotId,
    snapshotDigest: snapshot.snapshotDigest,
    shellClis: [],
    project: () => ({ key: "[]", manifests: [], skills: [], unavailable: [], programInstructions: [], shellClis: [] }),
    manifests: [],
    packages: [],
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
    assert.notEqual(resolved.tools.workflow?.deferLoading, true);
    assert.notEqual(resolved.tools.spawn_agent?.deferLoading, true);
    const searchDescription = resolved.tools.tool_search?.description;
    assert.equal(typeof searchDescription, "string");
    if (typeof searchDescription !== "string") throw new Error("tool_search must have a static description");
    assert.match(searchDescription, /generate_images/);
    assert.match(searchDescription, /generate_video/);
    const bound = resolved.tools.workflow!;
    assert.equal(typeof bound.description, "string");
    if (typeof bound.description !== "string") throw new Error("workflow must have a static description");
    assert.match(bound.description, /await tools\.tool_search\(\{query/);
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
      resolved.manifests.some((manifest) => manifest.name === "mcp__knowledge__knowledge_search"),
      false,
    );
    assert.equal(
      resolved.manifests.some((manifest) => manifest.name === "mcp__canvas__get_canvas_context"),
      false,
    );
  } finally {
    await resolved.dispose();
  }
});

void test("cloud product skills load on demand and resume from the same package as the MCP tool", async () => {
  const host = createCloudPlugins({
    internalApiToken: "runtime",
    knowledgeServiceUrl: "http://knowledge",
    canvasServiceUrl: "http://canvas",
  });
  const grants = { knowledge: { token: "opaque", expiresAt: new Date(Date.now() + 60000).toISOString() } };
  const frozen = host.authorizeTurn(grants, { sessionId: "chat", runId: "run", attemptEpoch: 1n }, "chat");
  const port = async () => {
    throw new Error("Unexpected browser access");
  };
  const ctx = {
    ...context,
    extensions: host.mount(frozen, { start: port, uploadFiles: port, publishScreenshot: port }),
  };
  const name = "knowledge@builtin:knowledge-search";
  const catalog = new ToolCatalog();
  const first = await catalog.resolve(ctx, providers, frozen);
  try {
    assert.ok(!first.manifests.some((item) => item.name === "mcp__knowledge__knowledge_search"));
    assert.ok(!first.skills.some((item) => item.name === name));
    const view = await pluginReceipt(first.tools.load_plugin!, "knowledge@builtin");
    const opened = first.catalogAt!(view, view.position);
    assert.ok(opened.tools.mcp__knowledge__knowledge_search?.deferLoading);
    const matches = await opened.tools.tool_search.execute?.({ query: "knowledge_search" }, {
      toolCallId: "lookup",
      messages: [],
    } as never);
    assert.partialDeepStrictEqual(matches, { tools: [{ name: "mcp__knowledge__knowledge_search" }] });
    const result = await opened.tools.load_skill.execute?.({ name }, { toolCallId: "load", messages: [] } as never);
    assert.match(JSON.stringify(result), /`knowledge_search`/);
  } finally {
    await first.dispose();
  }
  const resumed = await catalog.resolve(ctx, providers, frozen, {
    activeSkillName: name,
    skills: [
      { revision: "ws", name: "knowledge-search", description: "workspace skill", loadBody: async () => "workspace" },
    ],
  });
  try {
    assert.equal(resumed.activatedSkill?.name, name);
    assert.match(resumed.activatedSkill!.body, /`knowledge_search`/);
    const listing = resumed.extensionInstructions?.[0] ?? "";
    assert.match(listing, /knowledge@builtin \(active at turn start\)/);
    assert.ok(listing.includes('load_plugin({"id":"browser@builtin"})'));
    assert.ok(!listing.includes('load_plugin({"id":"knowledge@builtin"})'));
  } finally {
    await resumed.dispose();
  }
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
  const frozen = cloudCatalog.select();
  const mounted = cloudCatalog.mount(frozen, {
    browser: {
      async start() {
        throw new Error("Unexpected process");
      },
      async publishScreenshot() {
        throw new Error("Unexpected capture");
      },
      async uploadFiles() {
        throw new Error("Unexpected upload");
      },
    },
  });
  const catalog = await new ToolCatalog().resolve({ ...context, extensions: mounted }, providers, frozen);
  try {
    const { text, snapshot } = prepareProductInstructions(
      { ...catalog, memory: null, view: { deliveries: {} } },
      "2026-12-21T00:00:00Z",
    );
    const listing = text.match(/<available_plugins>(.*?)<\/available_plugins>/s)?.[1] ?? "";
    assert.ok(listing.includes('load_plugin({"id":"browser@builtin"})'));
    const loader = catalog.tools.load_plugin?.description;
    assert.ok(typeof loader === "string" && loader.includes(browser.manifest.description));
    assert.match(listing, /load_plugin.*tool_search/s);
    assert.doesNotMatch(text, /desktop@builtin|knowledge@builtin|browser__|i18n-inspect/);
    assert.doesNotMatch(JSON.stringify(snapshot), /browser@builtin/);
    assert.match(String(catalog.tools.tool_search?.description), /load_plugin/);
    assert.doesNotMatch(String(catalog.tools.tool_search?.description), /try different keywords/i);
    assert.ok(!catalog.tools.browser__open);
    const view = await pluginReceipt(catalog.tools.load_plugin!, "browser@builtin");
    const opened = catalog.catalogAt!(view, view.position);
    assert.match(JSON.stringify(view.calls), /browser__open/);
    assert.equal(
      catalog.manifests.some((tool) => tool.name.startsWith("desktop__")),
      false,
    );
    const tools = opened.manifests.filter(
      (tool) => tool.policy.pluginId === "browser@builtin" && tool.exposure !== "code-mode-only",
    );
    assert.equal(tools.length, 43);
    assert.ok(tools.every((tool) => tool.exposure === "deferred"));
    const screenshot = tools.find((tool) => tool.name === "browser__screenshot");
    assert.equal(screenshot?.policy.uiKind, "artifact");
    assert.equal(screenshot?.policy.effect, "add");
    const program = opened.manifests.find((tool) => tool.name === "workflow");
    assert.ok(program?.tool);
    assert.deepEqual(Object.keys((await asSchema(program.tool.inputSchema).jsonSchema).properties!), ["js"]);
    assert.ok(opened.manifests.some((m) => m.name === "browser__inspect_view" && m.policy.callableByCodeMode));
    assert.equal(screenshot?.policy.callableByCodeMode, undefined);
    assert.equal(tools.find((tool) => tool.name === "browser__open")?.policy.effect, "unknown");
    assert.ok(!opened.tools.load_skill);
    assert.ok(!opened.tools["doubaowork-i18n__publish_report"]);
    const selected = await pluginReceipt(catalog.tools.load_plugin!, "doubaowork-i18n@builtin");
    const inspection = catalog.catalogAt!(selected, selected.position);
    assert.ok(!inspection.tools.browser__open);
    assert.ok(!Object.keys(inspection.tools).some((name) => name.startsWith("doubaowork-i18n__")));
    const result = await inspection.tools.load_skill.execute?.({ name: "doubaowork-i18n@builtin:i18n-inspect" }, {
      toolCallId: "skill",
      messages: [],
    } as never);
    assert.match(JSON.stringify(result), /browser__snapshot/);
    assert.match(JSON.stringify(result), /workflow/);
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
        assert.doesNotMatch(String(catalog.tools.workflow?.description), new RegExp(name));
      }
    } finally {
      await catalog.dispose();
    }
  }
});
