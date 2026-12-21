import assert from "node:assert/strict";

import type { AgentPluginContext, ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import { type AgentToolManifest, buildAgentToolRouter, emptySessionView, toolOutcomeData } from "@repo/runtime-core";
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
    return { ...set, ...active, instructions, issued };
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
    assert.equal(tools.length, 44);
    assert.ok(tools.every((m) => m.exposure === "deferred" && m.policy.pluginApprovalKey?.digest));
    assert.equal(tools.find((m) => m.name === "browser__code_mode")?.policy.pluginApprovalKey?.session, false);
    assert.ok(active.tools.load_skill);
    assert.ok(!active.activeTools.some((name) => name.startsWith("browser__")));
    assert.deepEqual(
      (await catalog.project(view)).activeTools.filter((name) => name.startsWith("browser__")),
      ["browser__open"],
    );
    assert.deepEqual(
      set.project(view, 3).skills.map((s) => s.name),
      ["browser@builtin:i18n-inspect"],
    );
  } finally {
    await set.dispose();
  }
}
