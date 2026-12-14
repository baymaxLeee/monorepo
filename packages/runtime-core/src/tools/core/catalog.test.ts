import assert from "node:assert/strict";
import test from "node:test";

import { agentTools } from "@ui-sdk/core/agent";
import { asSchema, generateText, tool, type Tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";

import { emptySessionView } from "../../protocol/session-projection/fold.js";
import type { AgentToolPort } from "../delegation/agent-tools.js";
import { AgentToolRegistry } from "../router.js";
import { buildAgentToolRouter, createPortableToolRegistry } from "./catalog.js";
import { ModelCatalog } from "./loadout.js";
import { defineAgentTool, withToolExposure } from "./manifest.js";

const delegation = {
  spawn: async ({ taskName }) => ({
    taskId: `task-${taskName}`,
    childSessionId: `session-${taskName}`,
    name: taskName,
  }),
  send: async ({ target, mode }) => ({ taskId: target, status: mode === "queue" ? "queued" : "triggered" }),
  wait: async () => ({ status: "timeout", tasks: [] }),
  interrupt: async ({ target }) => ({ taskId: target, status: "interrupted" }),
  list: async () => ({ tasks: [] }),
} satisfies AgentToolPort<Record<string, never>>;
const webSearch = async (input: { query: string }) => ({ query: input.query, untrusted: true as const, results: [] });

test("portable manifests do not duplicate shared runtime core tools", async () => {
  await using resources = new AsyncDisposableStack();
  const portable = createPortableToolRegistry({ resources, delegation, webSearch });
  assert.deepEqual(portable.manifests.map((manifest) => manifest.name).sort(), [
    "code_mode",
    "followup_task",
    "interrupt_agent",
    "list_agents",
    "send_message",
    "spawn_agent",
    "update_plan",
    "wait_agent",
    "web_fetch",
    "web_search",
  ]);
  const registry = buildAgentToolRouter(portable.manifests, []);
  assert.doesNotMatch(String(registry.tools.spawn_agent?.description), /directly solvable/);
  for (const name of [
    "code_mode",
    "spawn_agent",
    "send_message",
    "followup_task",
    "wait_agent",
    "interrupt_agent",
    "list_agents",
    "web_search",
    "web_fetch",
    "tool_search",
    "update_plan",
    "ask_user",
  ]) {
    assert.notEqual(
      registry.manifests.find((manifest) => manifest.name === name)?.tool?.deferLoading,
      true,
      `${name} should remain in the hot tool surface`,
    );
  }
});

test("each main sampling request includes the complete direct agent catalog", async () => {
  await using resources = new AsyncDisposableStack();
  const view = emptySessionView();
  const catalog = buildAgentToolRouter(createPortableToolRegistry({ resources, delegation, webSearch }).manifests, []);
  const projectionOwner = new ModelCatalog(catalog);
  const firstRequest = await projectionOwner.project(view);
  const boundary = { historyRevision: view.position, toolCatalogDigest: firstRequest.digest };
  for (const name of ["spawn_agent", "followup_task", "send_message", "wait_agent", "interrupt_agent", "list_agents"]) {
    assert.ok(firstRequest.tools[name], name);
    assert.ok(firstRequest.activeTools.includes(name), name);
  }
  const projection = await projectionOwner.project(view, boundary.historyRevision);
  assert.strictEqual(projection, firstRequest);
  assert.equal(projection.digest, boundary.toolCatalogDigest);
});

test("only the built-in router can register tool_search", () => {
  const registry = new AgentToolRegistry();
  const search = registry.finalize().manifests.find((manifest) => manifest.name === "tool_search")!;
  assert.throws(() => registry.register(search), /duplicate agent tool tool_search/);
});

test("interaction and tool discovery are public runtime tools", async () => {
  await using resources = new AsyncDisposableStack();
  const core = new AgentToolRegistry().finalize();
  assert.deepEqual(
    core.manifests.map(({ name }) => name),
    ["ask_user", "tool_search"],
  );

  const registry = createPortableToolRegistry({ resources, delegation, webSearch });
  const withoutDeferred = buildAgentToolRouter(registry.manifests, []);
  assert.equal(
    withoutDeferred.manifests.some(({ name }) => name === "tool_search"),
    true,
  );
  assert.equal("tool_search" in withoutDeferred.tools, true);
  assert.equal("ask_user" in withoutDeferred.tools, true);

  const deferred = withToolExposure(
    defineAgentTool(
      "optional_media",
      tool({ description: "Create optional media.", inputSchema: z.object({}) }),
      { capability: "media", effect: "add", execution: "inline", trust: "closed" },
      { summary: "Create optional media." },
    ),
    "deferred",
  );
  const withDeferred = buildAgentToolRouter([...registry.manifests, deferred], []);
  assert.equal(
    withDeferred.manifests.some(({ name }) => name === "tool_search"),
    true,
  );
  const description = withDeferred.tools.tool_search?.description;
  if (typeof description !== "string") assert.fail("tool_search must have a static description");
  assert.match(description, /optional_media/);
});

test("router finalization keeps direct, deferred, model-only, code-mode-only and hidden surfaces distinct", () => {
  const create = (name: string, exposure: Parameters<typeof withToolExposure>[1], callableByCodeMode = false) =>
    withToolExposure(
      defineAgentTool(
        name,
        tool({ description: name, inputSchema: z.object({}) }),
        {
          capability: "search",
          effect: "read",
          execution: "inline",
          trust: "open-world",
          ...(callableByCodeMode ? { callableByCodeMode: true } : {}),
        },
        { summary: name },
      ),
      exposure,
    );
  const registry = new AgentToolRegistry();
  registry.registerAll([
    create("direct", "direct", true),
    create("deferred", "deferred", true),
    create("direct_model", "direct-model-only"),
    create("deferred_model", "deferred-model-only"),
    create("code_only", "code-mode-only", true),
    create("hidden", "hidden"),
  ]);
  const router = registry.finalize();

  assert.equal(router.tools.deferred?.deferLoading, true);
  assert.equal(router.tools.deferred_model?.deferLoading, true);
  assert.equal(router.tools.direct?.deferLoading, undefined);
  assert.ok(!router.activeTools.includes("code_only"));
  assert.ok(!router.activeTools.includes("hidden"));
  assert.ok(router.activeTools.includes("tool_search"));
});

test("UI agent bridge tools are opt-in for a turn", async () => {
  await using resources = new AsyncDisposableStack();
  const ordinary = createPortableToolRegistry({ resources, delegation, webSearch });
  assert.equal(
    ordinary.manifests.some((manifest) => manifest.name === "snapshot"),
    false,
  );

  const enabled = createPortableToolRegistry({ resources, delegation, webSearch, uiAgent: true });
  for (const { name, description, inputSchema } of agentTools) {
    const manifest = enabled.manifests.find((candidate) => candidate.name === name);
    assert.ok(manifest?.tool);
    assert.equal(manifest.tool.description, description);
    assert.deepEqual(await asSchema(manifest.tool.inputSchema).jsonSchema, inputSchema);
    assert.equal(manifest.tool.strict, false);
    assert.equal(manifest.policy.trust, "private-untrusted");
    assert.equal(manifest.policy.effect, name === "snapshot" ? "read" : "update");
    assert.equal(manifest.policy.execution, "client");
    assert.equal(manifest?.policy.uiKind, "agent-ui");
  }
});

test("the first model request advertises research strategies and searchable tools without their schemas", async () => {
  await using resources = new AsyncDisposableStack();
  const registry = createPortableToolRegistry({ resources, delegation, webSearch });
  const image = withToolExposure(
    defineAgentTool(
      "generate_images",
      tool({
        description: "Generate an image",
        inputSchema: z.object({ prompt: z.string() }),
      }),
      { capability: "media", effect: "add", execution: "inline", trust: "closed" },
      { summary: "Generate images." },
    ),
    "deferred",
  );
  const plugin = { ...image, name: "mcp__knowledge__search", policy: { ...image.policy, source: "mcp" as const } };
  const unavailable = { ...image, name: "unavailable_video", tool: undefined };
  const compiled = buildAgentToolRouter([...registry.manifests, image, unavailable], [plugin]);
  const probe = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: "done" }],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
  await generateText({
    model: probe,
    ...(await new ModelCatalog(compiled).project(emptySessionView())),
    prompt: "Research repositories and illustrate the result",
  });
  const first = probe.doGenerateCalls[0].tools ?? [];
  assert.deepEqual(first.map((t) => t.name).sort(), [
    "ask_user",
    "code_mode",
    "followup_task",
    "interrupt_agent",
    "list_agents",
    "send_message",
    "spawn_agent",
    "tool_search",
    "update_plan",
    "wait_agent",
    "web_fetch",
    "web_search",
  ]);
  const search = first.find((t) => t.name === "tool_search");
  assert.ok(search?.type === "function");
  assert.match(search.description ?? "", /generate_images/);
  assert.match(search.description ?? "", /mcp__knowledge/);
  assert.doesNotMatch(search.description ?? "", /unavailable_video/);
  assert.equal(probe.doGenerateCalls.length, 1);
});

test("child model catalogs reject root-only client capabilities", async () => {
  await using resources = new AsyncDisposableStack();
  const registry = createPortableToolRegistry({ resources, delegation, webSearch, uiAgent: true });
  const compiled = buildAgentToolRouter(registry.manifests, []);
  const child = emptySessionView();
  Object.assign(child.deliveries, {
    assignment: {
      deliveryId: "assignment",
      introducedAt: 1,
      introducedIndex: 0,
      startedAt: "2026-12-09T00:00:00.000Z",
      status: "admitted",
      principal: { type: "agent", id: "parent" },
      source: { channel: "delegation", onBehalfOf: { type: "user", id: "user" } },
    },
  });

  const catalog = new ModelCatalog(compiled);
  const rootProjection = await catalog.project(emptySessionView());
  const childProjection = await catalog.project(child);

  for (const projection of [rootProjection, childProjection]) {
    assert.ok(projection.activeTools.includes("spawn_agent"));
    assert.doesNotMatch(
      String(projection.tools.spawn_agent.description),
      /same (?:model )?step|start independent tasks/i,
    );
  }
  assert.ok(rootProjection.activeTools.includes("ask_user"));
  for (const name of ["ask_user", "snapshot", "query", "act"]) {
    assert.ok(rootProjection.activeTools.includes(name));
    assert.ok(!childProjection.activeTools.includes(name));
    assert.equal(childProjection.tools[name], undefined);
    assert.ok(childProjection.rootOnlyToolNames.includes(name));
  }
  assert.deepEqual(rootProjection.rootOnlyToolNames, []);
  assert.notEqual(childProjection.digest, rootProjection.digest);
});

test("Code Mode can call scheduled catalog tools without deadlocking on its own admission", async () => {
  await using resources = new AsyncDisposableStack();
  const registry = createPortableToolRegistry({ resources, delegation, webSearch });
  const compiled = buildAgentToolRouter(registry.manifests, []);
  const execute = (compiled.tools.code_mode as Tool<{ js: string }, unknown>).execute!;
  const output = await execute(
    { js: 'return await tools.web_search({query:"runtime scheduler"})' },
    { toolCallId: "code", messages: [], context: {} },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(output)), {
    ok: true,
    status: "completed",
    data: { ok: true, status: "completed", data: { query: "runtime scheduler", untrusted: true, results: [] } },
  });
  const denied = await execute(
    { js: "return await tools.write_file({})" },
    { toolCallId: "denied", messages: [], context: {} },
  );
  assert.match(JSON.stringify(denied), /Unknown tool: write_file/);
});
