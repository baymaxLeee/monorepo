import assert from "node:assert/strict";
import test from "node:test";

import {
  experimental_getToolCaller as getToolCaller,
  experimental_toolCaller as toolCaller,
} from "@ai-sdk/provider-utils";
import { tool, type ToolExecutionOptions } from "ai";
import { z } from "zod";

import { defineAgentTool, defineUnavailableCapability, manifestsToTools } from "./manifest.js";
import { isToolOutcome } from "./outcome.js";
import type { ToolEffectJournal } from "./types.js";

const options = { toolCallId: "manifest-test", messages: [], context: undefined };

void test("manifest wrapping preserves local tool callers and wraps their bound results", async () => {
  const caller = toolCaller(
    tool({
      inputSchema: z.object({ js: z.string() }),
      execute: async () => "unbound",
    }),
    {
      type: "local",
      bind: () =>
        tool({
          inputSchema: z.object({ js: z.string() }),
          execute: async () => 42,
        }),
      prepareModelMessage: () => "catalog",
    },
  );
  const manifest = defineAgentTool(
    "caller",
    caller,
    {
      capability: "search",
      effect: "read",
      trust: "open-world",
      execution: "inline",
    },
    { summary: "Test caller." },
  );

  const preserved = getToolCaller(manifest.tool);
  assert.equal(preserved?.type, "local");
  assert.ok(preserved?.type === "local");
  assert.equal(preserved.prepareModelMessage?.({}), "catalog");
  const bound = preserved.bind({});
  assert.ok(bound.execute);
  const result = await bound.execute({ js: "return 42" }, options as ToolExecutionOptions<unknown>);
  assert.ok(isToolOutcome(result));
  assert.deepEqual(result, { ok: true, status: "completed", data: 42 });
});

test("tool conversion rejects duplicate manifest names", () => {
  const manifest = defineUnavailableCapability(
    "duplicate",
    { capability: "external", effect: "none", trust: "closed", execution: "inline" },
    { summary: "Duplicate test capability." },
  );

  assert.throws(() => manifestsToTools([manifest, manifest]), /duplicate agent tool duplicate/);
});

test("effect journal claims before execution and replays one committed result", async () => {
  let executions = 0;
  let stored: unknown;
  const journal: ToolEffectJournal = {
    claim: async () => (stored === undefined ? { state: "execute" } : { state: "replay", output: stored }),
    settle: async ({ output }) => {
      stored = output;
    },
  };
  const manifest = defineAgentTool(
    "journaled-write",
    tool({
      inputSchema: z.object({ value: z.number() }),
      execute: async ({ value }) => ({ value, execution: ++executions }),
    }),
    { capability: "external", effect: "write", trust: "open-world", execution: "durable" },
    { summary: "Journal a write." },
  );
  const converted = manifestsToTools([manifest], journal)["journaled-write"]!;
  assert.ok(converted.execute);
  const first = await converted.execute({ value: 7 }, options as ToolExecutionOptions<unknown>);
  const replay = await converted.execute({ value: 7 }, options as ToolExecutionOptions<unknown>);
  assert.equal(executions, 1);
  assert.deepEqual(replay, first);
});

test("effect journal replays a committed structured failure without executing again", async () => {
  let executions = 0;
  let stored: unknown;
  let storedError: string | undefined;
  const journal: ToolEffectJournal = {
    claim: async () =>
      stored === undefined
        ? { state: "execute" }
        : { state: "replay", output: stored, ...(storedError ? { error: storedError } : {}) },
    settle: async ({ output, error }) => {
      stored = output;
      storedError = error;
    },
  };
  const manifest = defineAgentTool(
    "journaled-failure",
    tool({
      inputSchema: z.object({ value: z.number() }),
      execute: async (): Promise<string> => {
        executions++;
        throw new Error("host failed after admission");
      },
    }),
    { capability: "external", effect: "write", trust: "open-world", execution: "durable" },
    { summary: "Journal a failed write." },
  );
  const converted = manifestsToTools([manifest], journal)["journaled-failure"]!;
  assert.ok(converted.execute);
  const first = await converted.execute({ value: 7 }, options as ToolExecutionOptions<unknown>);
  const replay = await converted.execute({ value: 7 }, options as ToolExecutionOptions<unknown>);
  assert.equal(executions, 1);
  assert.deepEqual(replay, first);
  assert.ok(isToolOutcome(replay) && replay.status === "failed");
});

test("read tools retry transient network failures while write tools never replay", async () => {
  let readCalls = 0;
  const read = defineAgentTool(
    "read-network",
    tool({
      inputSchema: z.object({}),
      execute: async () => {
        readCalls++;
        if (readCalls === 1) throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
        return "recovered";
      },
    }),
    { capability: "external", effect: "read", trust: "open-world", execution: "inline" },
    { summary: "Read network state." },
  );
  const readResult = await read.tool!.execute!({}, options as ToolExecutionOptions<unknown>);
  assert.equal(readCalls, 2);
  assert.deepEqual(readResult, { ok: true, status: "completed", data: "recovered" });

  let writeCalls = 0;
  const write = defineAgentTool(
    "write-network",
    tool({
      inputSchema: z.object({}),
      execute: async (): Promise<string> => {
        writeCalls++;
        throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
      },
    }),
    { capability: "external", effect: "write", trust: "open-world", execution: "inline" },
    { summary: "Write network state." },
  );
  const writeResult = await write.tool!.execute!({}, options as ToolExecutionOptions<unknown>);
  assert.equal(writeCalls, 1);
  assert.ok(isToolOutcome(writeResult) && writeResult.status === "failed");
});
