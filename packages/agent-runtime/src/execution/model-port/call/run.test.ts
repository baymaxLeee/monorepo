import assert from "node:assert/strict";
import test from "node:test";

import type { ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";

import { appendWorkspaceChangeEvent } from "../../../context/environment.js";
import { createModelStreamRetryPolicy } from "./retry.js";
import { executeSessionModelRun } from "./run.js";

test("preserves the provider stream error instead of replacing it with a missing-step error", async () => {
  const quota = Object.assign(new Error("AI token quota exceeded"), { code: "USER_TOKEN_QUOTA_EXCEEDED" });
  const signal = new AbortController().signal;

  await assert.rejects(
    executeSessionModelRun({
      sessionId: "session",
      turnId: "turn",
      stepNumber: 0,
      inputTokens: 0,
      contextLimits: { contextWindow: 16_000, maxOutputTokens: 1_000 },
      retry: createModelStreamRetryPolicy({ signal, emit: () => undefined }),
      rootOnlyToolNames: [],
      takenCallIds: [],
      pendingProviderCallIds: new Set(),
      modelRun: {
        model: new MockLanguageModelV4({
          doStream: async () => {
            throw quota;
          },
        }),
        tools: {},
      },
      messages: [{ role: "user", content: "hello" }],
      signal,
      publishChunk: (chunk) => assert.notEqual(chunk.type, "error"),
      onOutput: () => undefined,
    }),
    (error) => error === quota,
  );
});

for (const rounds of [0, 1, 2, "completed after approval"] as const)
  test("the SDK wire preserves a deferred provider call across local work, " + rounds, async () => {
    const signal = new AbortController().signal;
    const messages: ModelMessage[] = [
      { role: "user", content: "initial" },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "server", toolName: "search", input: {}, providerExecuted: true },
          ...(rounds ? [{ type: "tool-call" as const, toolCallId: "local", toolName: "write", input: {} }] : []),
        ],
      },
    ];
    if (rounds)
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "write",
            toolCallId: "local",
            output: { type: "error-text", value: "denied" },
          },
        ],
      });
    if (rounds === 2)
      messages.push(
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "local-2", toolName: "write", input: {} }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolName: "write",
              toolCallId: "local-2",
              output: { type: "text", value: "done" },
            },
          ],
        },
      );
    const received = rounds === "completed after approval";
    if (received)
      messages.push(
        { role: "user", content: "Approval recorded" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-result",
              toolName: "search",
              toolCallId: "server",
              output: { type: "text", value: "search receipt" },
            },
            { type: "text", text: "done" },
          ],
        },
        { role: "user", content: "continue" },
      );
    const pendingProviderCallIds = new Set<string>(received ? [] : ["server"]);
    let captured = "";
    const seen = new Error("captured");
    const input = {
      sessionId: "s",
      turnId: "t",
      stepNumber: 1,
      inputTokens: 0,
      contextLimits: { contextWindow: 16000, maxOutputTokens: 1000 },
      retry: createModelStreamRetryPolicy({ signal, emit: () => undefined }),
      rootOnlyToolNames: [],
      takenCallIds: [],
      modelRun: {
        model: new MockLanguageModelV4({
          provider: "openai.responses",
          doStream: async ({ prompt }) => {
            captured = JSON.stringify(prompt);
            throw seen;
          },
        }),
        tools: {},
        instructions: "system",
      },
      pendingProviderCallIds,
      messages: appendWorkspaceChangeEvent(messages, ["notes.txt"], pendingProviderCallIds),
      trailingUserNote: "length continuation",
      signal,
      publishChunk() {},
      onOutput() {},
    };
    await assert.rejects(executeSessionModelRun(input), (error) => error === seen);
    assert.match(captured, /"providerExecuted":true/);
    assert.doesNotMatch(captured, /outcome is unknown/);
    assert.match(captured, /length continuation/);
    if (received) {
      assert.equal(captured.match(/search receipt/g)?.length, 1);
      assert.ok(captured.indexOf("server") < captured.indexOf("Approval recorded"));
      assert.ok(captured.indexOf("Approval recorded") < captured.indexOf("search receipt"));
      return;
    }
    assert.ok(captured.indexOf("length continuation") < captured.indexOf("initial"));
    assert.ok(captured.indexOf("initial") < captured.indexOf("notes.txt"));
    assert.ok(captured.indexOf("notes.txt") < captured.indexOf("server"));
  });
