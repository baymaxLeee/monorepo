import assert from "node:assert/strict";

import type { AgentPluginContext, ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import type { BrowserSandbox } from "@repo/browser";
import {
  createCodeModeManifest,
  type AgentToolManifest,
  buildAgentToolRouter,
  emptySessionView,
  toolOutcomeData,
} from "@repo/runtime-core";
import { ModelCatalog } from "@repo/runtime-core/testing";

import { PluginManager } from "../plugin-manager.js";
import { browser } from "../plugins.js";

/** Drive the same model-facing activation and committed receipts in host contract tests. */
export async function loadTestPlugins(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext) {
  const set = await new PluginManager().load(snapshot, context);
  try {
    const turnId = context.skillSource?.history?.turnId ?? "turn";
    const view = emptySessionView();
    const loader = set.manifests.find((item) => item.name === "load_plugin")?.tool;
    const calls: Record<string, unknown> = {};
    const instructions: string[] = [];
    let position = 0;
    for (const { id } of set.packages) {
      assert.ok(loader?.execute);
      const output = await loader.execute({ id } as never, { toolCallId: id, messages: [], context: undefined });
      const data = toolOutcomeData(output);
      assert.ok(data && typeof data === "object" && "instructions" in data && typeof data.instructions === "string");
      if (data.instructions) instructions.push(data.instructions);
      calls[id] = {
        owner: { turnId },
        capability: { name: "load_plugin" },
        outcome: "completed",
        closedAt: position++,
        output,
      };
    }
    const issued = {
      ...view,
      session: { ...view.session, latestTurnId: turnId },
      position,
      calls,
    } as unknown as typeof view;
    const active = set.project(issued, position);
    return { ...set, ...active, codeMode: createCodeModeManifest([], active.programs), instructions, issued };
  } catch (error) {
    await set.dispose();
    throw error;
  }
}

export async function pluginReceipt(tool: NonNullable<AgentToolManifest["tool"]>, id: string, turnId = "turn") {
  const output = await tool.execute!({ id } as never, { toolCallId: id, messages: [], context: undefined });
  const view = emptySessionView();
  return {
    ...view,
    session: { ...view.session, latestTurnId: turnId },
    position: 2,
    calls: {
      [id]: { owner: { turnId }, capability: { name: "load_plugin" }, outcome: "completed", closedAt: 1, output },
    },
  } as unknown as typeof view;
}

/** Shared host contract. Project both sides of each committed boundary without opening a device. */
export async function assertBrowserContract(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext) {
  const set = await new PluginManager().load(snapshot, context);
  try {
    const id = browser.manifest.id;
    assert.deepEqual(snapshot.plugins.find((p) => p.manifest.id === id)?.manifest, browser.manifest);
    assert.deepEqual(
      set.manifests.map((tool) => tool.name),
      ["load_plugin"],
    );
    const issued = await pluginReceipt(set.manifests[0]!.tool!, id);
    const receipt = toolOutcomeData(issued.calls[id]!.output);
    assert.ok(receipt && typeof receipt === "object" && "instructions" in receipt && "tools" in receipt);
    assert.equal(typeof receipt.instructions, "string");
    assert.match(String(receipt.instructions), /untrusted/i);
    assert.doesNotMatch(String(receipt.instructions), /wait_for_new_tab|inspect_view|review:true|chrome:\/\/inspect/);
    const view = {
      ...issued,
      turns: {
        previous: { turnId: "previous", cause: { deliveryId: "first" } },
        turn: { turnId: "turn", follows: "previous", cause: { deliveryId: "next" } },
      },
      calls: {
        ...issued.calls,
        old: {
          owner: { turnId: "previous" },
          capability: { name: "tool_search" },
          outcome: "completed",
          closedAt: 0,
          output: { tools: [{ name: "browser__click" }] },
        },
        search: {
          owner: { turnId: "turn" },
          capability: { name: "tool_search" },
          outcome: "completed",
          closedAt: 2,
          output: { tools: [{ name: "browser__open" }] },
        },
      },
      position: 3,
    } as unknown as typeof issued;
    const catalog = new ModelCatalog(
      buildAgentToolRouter(set.manifests, {
        catalogAt: (state, before) => buildAgentToolRouter(set.project(state, before).manifests),
      }),
    );
    const before = await catalog.project(view, 1);
    assert.ok(!before.manifests.some((m) => m.name.startsWith("browser__")));
    const active = await catalog.project(view, 2);
    const tools = active.manifests.filter((m) => m.policy.pluginId === id);
    assert.equal(tools.length, 43);
    assert.deepEqual(
      receipt.tools,
      tools.map((m) => m.name),
    );
    assert.ok(tools.every((m) => m.exposure === "deferred" && m.policy.pluginApprovalKey?.digest));
    assert.deepEqual(set.project(view, 1).programs, []);
    assert.deepEqual(
      set.project(view, 2).programs.map((p) => p.pluginId),
      [id],
    );
    assert.ok(active.tools.load_skill);
    assert.ok(!active.activeTools.some((name) => name.startsWith("browser__")));
    const opened = await catalog.project(view);
    assert.deepEqual(
      opened.activeTools.filter((name) => name.startsWith("browser__")),
      ["browser__open"],
    );
    assert.match(String(opened.tools.browser__open?.description), /chrome:\/\/inspect/);
    assert.deepEqual(
      set.project(view, 3).skills.map((s) => s.name),
      ["browser@builtin:i18n-inspect"],
    );
  } finally {
    await set.dispose();
  }
}

/** Exercise the product binding with a real or instrumented browser port. */
export function browserCalls(sandbox: BrowserSandbox, resources: AsyncDisposableStack, signal: AbortSignal) {
  const { manifests, program } = browser.mount(() => sandbox).bind(resources, signal);
  assert.ok(program);
  const { pluginId } = program;
  const codeMode = createCodeModeManifest([], [program]);
  async function call(name: string, args: Record<string, unknown> = {}, reportProgress?: (value: unknown) => void) {
    const tool = name === "code_mode" ? codeMode.tool : manifests.find((m) => m.name === "browser__" + name)?.tool;
    assert.ok(tool?.execute);
    const input = name === "code_mode" ? { plugin: pluginId, ...args } : args;
    const options = {
      toolCallId: "fixture-call",
      messages: [],
      context: undefined,
      abortSignal: signal,
      reportProgress,
    };
    const output = (await tool.execute(input as never, options)) as {
      status: string;
      data: Record<string, unknown>;
      error?: { message: string };
    };
    if (output.status !== "completed") throw new Error(output.error?.message ?? "Call failed");
    return output.data;
  }
  return { call, codeMode };
}
