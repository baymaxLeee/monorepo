import assert from "node:assert/strict";
import test from "node:test";

import { asSchema, tool } from "ai";
import { RunDetachedBridgeRequestError, RunTimeoutError } from "run";
import { z } from "zod";

import { defineAgentTool } from "../core/manifest.js";
import { createWorkflowManifest } from "./manifest.js";
import { runProgramStep, programFailure, type Child } from "./program.js";

test("the program has one stable js-only schema", async () => {
  const manifest = createWorkflowManifest();
  assert.equal(manifest.name, "workflow");
  assert.equal(manifest.policy.codeModeCaller, true);
  const schema = asSchema(manifest.tool!.inputSchema);
  const contract = await schema.jsonSchema;
  assert.deepEqual(Object.keys(contract.properties!), ["js"]);
  assert.equal(contract.additionalProperties, false);
  assert.equal((await schema.validate!({ js: "return 1", plugin: "other" })).success, false);
  assert.match(programFailure(new RunTimeoutError(123), []).message, /Promise\.all/);
  assert.match(programFailure(new RunDetachedBridgeRequestError("detached"), []).message, /Await every tool/);
});

test("program search filters before limiting and only the selected method issues a child call", async () => {
  const read = defineAgentTool(
    "docs__read-page",
    tool({
      description: "Read a page",
      inputSchema: z.strictObject({ page: z.number() }),
      execute: async (): Promise<string> => assert.fail("discovery must never execute a tool"),
    }),
    { capability: "search", trust: "open-world", execution: "inline", effect: "read", callableByCodeMode: true },
    { summary: "Read a page" },
    { exposure: "code-mode-only" },
  );
  const program = {
    js: `const { tools: matches } = await tools.tool_search({query:"docs__",limit:1});
      const [method] = matches;
      if (matches.length !== 1 || !method.description.includes('tools["docs__read-page"](')) return;
      return await tools[method.name]({page:2});`,
  };
  const result = await runProgramStep(
    program,
    [
      { ...read, name: "docs__hidden", exposure: "hidden" },
      { ...read, name: "docs__direct", exposure: "direct-model-only" },
      read,
    ],
    [],
    { callId: "lookup", sessionId: "s", catalogRevision: "revision" },
  );
  assert.equal(result.status, "interrupted");
  assert.deepEqual(
    result.calls.map(({ manifest, input }) => [manifest.name, input]),
    [[read.name, { page: 2 }]],
  );
});

test("the signed continuation binds issued tools and consumes the whole child batch once", async () => {
  const tools = ["a__read", "b__read"].map((name) =>
    defineAgentTool(
      name,
      tool({
        description: name,
        inputSchema: z.strictObject({}),
        execute: async (): Promise<string> => assert.fail("runner must never dispatch"),
      }),
      { capability: "search", trust: "open-world", execution: "inline", effect: "read", callableByCodeMode: true },
      { summary: name },
    ),
  );
  const program = { js: "return await Promise.all([tools.a__read(),tools.b__read()])" };
  const identity = { callId: "one", sessionId: "s", catalogRevision: "revision" };
  const result = await runProgramStep(program, tools, [], identity);
  assert.equal(result.status, "interrupted");
  const calls: Child[] = result.calls.map(({ manifest, ordinal, program }) => ({
    capability: { kind: "tool", name: manifest.name },
    ordinal,
    program,
    output: { ok: true, status: "completed", data: ordinal },
    outcome: "completed",
  }));
  assert.deepEqual(
    calls.map((c) => c.capability.name),
    ["a__read", "b__read"],
  );
  const persisted = JSON.parse(JSON.stringify(calls));
  const resumed = { ...identity, cursor: JSON.parse(JSON.stringify(result.cursor)) };
  assert.ok(!JSON.stringify(persisted).includes(result.cursor.continuation));
  await assert.rejects(runProgramStep(program, tools, persisted, identity), /checkpoint/);
  await assert.rejects(runProgramStep(program, tools, persisted, { ...resumed, sessionId: "other" }));
  await assert.rejects(runProgramStep(program, tools, persisted, { ...resumed, catalogRevision: "other" }));
  await assert.rejects(
    runProgramStep(program, tools, persisted, { ...resumed, cursor: { ...result.cursor, signingKey: "changed" } }),
  );
  assert.deepEqual(await runProgramStep(program, tools, persisted, resumed), {
    status: "completed",
    data: { steps: ["a__read", "b__read"], result: [0, 1] },
  });
  await assert.rejects(
    runProgramStep(program, tools, [{ ...calls[0]!, outcome: "failed" }], resumed),
    /did not complete/,
  );
});
