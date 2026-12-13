import assert from "node:assert/strict";
import test from "node:test";

import { generateText, tool, type Tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";

import { modelRequest } from "../../execution/model-port/call/model.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/fold.js";
import { buildAgentToolRouter } from "../core/catalog.js";
import { ModelCatalog } from "../core/loadout.js";
import { defineAgentTool, withToolExposure } from "../core/manifest.js";

test("only a committed discovery exposes a deferred schema in a fresh ModelRun", async () => {
  const optional = withToolExposure(
    defineAgentTool(
      "image",
      tool({ description: "Generate an image", inputSchema: z.object({}) }),
      { capability: "media", effect: "add", execution: "inline", trust: "closed" },
      { summary: "Generate image" },
    ),
    "deferred",
  );
  const router = buildAgentToolRouter([optional], []);
  const view = emptySessionView();
  const catalog = new ModelCatalog(router);
  const initial = await catalog.project(view);
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "tool-call", toolCallId: "c", toolName: "tool_search", input: '{"query":"image"}' }],
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
  const result = await generateText({ ...modelRequest({ model, ...initial }), prompt: "Find image" });
  assert.equal(result.toolResults.length, 0);
  assert.ok(!model.doGenerateCalls[0].tools?.some((t) => t.name === "image"));
  const output = await (router.tools.tool_search as Tool<{ query: string }, unknown>).execute!(
    { query: "image" },
    { toolCallId: "c", messages: [], context: {} },
  );
  assert.deepEqual(
    (output as { tools: { name: string }[] }).tools.map((t) => t.name),
    ["image"],
  );
  const imported = { id: "history", role: "assistant", parts: [{ type: "tool", name: "tool_search", output }] };
  foldLine(
    view,
    {
      at: new Date().toISOString(),
      facts: [
        { type: "session.started", data: {} },
        { type: "delivery.admitted", data: { deliveryId: "d", history: [imported] } },
        { type: "turn.started", data: { turnId: "t", cause: { deliveryId: "d" }, follows: null } },
        { type: "delivery.consumed", data: { turnId: "t", deliveryId: "d", parts: [], history: [imported] } },
      ],
    } as Parameters<typeof foldLine>[1],
    0,
  );
  const next = await catalog.project(view);
  await generateText({ ...modelRequest({ model, ...next }), prompt: "Next request" });
  assert.ok(model.doGenerateCalls[1].tools?.some((t) => t.name === "image"));
  assert.notEqual(initial.digest, next.digest);
});
