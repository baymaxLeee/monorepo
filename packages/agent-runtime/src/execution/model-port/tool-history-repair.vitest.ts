import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { repairToolHistory } from "./tool-history-repair.js";

const call = { type: "tool-call" as const, toolCallId: "old-call", toolName: "work", input: {} };
const calling: ModelMessage = { role: "assistant", content: [call] };
const user: ModelMessage = { role: "user", content: "What happened?" };
const result = {
  type: "tool-result" as const,
  toolCallId: call.toolCallId,
  toolName: call.toolName,
  output: { type: "json" as const, value: { saved: true } },
};
const unknownResult = {
  ...result,
  output: { type: "error-text", value: expect.stringContaining("execution outcome is unknown") },
};
describe("saved tool history", () => {
  it.each([
    "inline-result",
    "sdk-approval",
    "duplicate-call",
    "late-result",
    "earlier-result",
    "nested-provider-call",
    "provider-approval",
  ])("leaves %s history untouched", (kind) => {
    let messages: ModelMessage[] = [calling, user];
    if (kind === "inline-result") messages = [{ role: "assistant", content: [call, result] }, user];
    if (kind === "sdk-approval") {
      const request = {
        type: "tool-approval-request" as const,
        approvalId: "approval",
        toolCallId: call.toolCallId,
      };
      messages = [{ role: "assistant", content: [call, request] }, user];
    }
    if (kind === "duplicate-call") messages.push(calling);
    if (kind === "late-result") messages.push({ role: "tool", content: [result] });
    if (kind === "earlier-result") messages.unshift({ role: "tool", content: [result] });
    if (kind === "nested-provider-call") {
      const run = { ...call, providerExecuted: true, toolCallId: "srvtoolu_run" };
      const fromRun = {
        anthropic: { caller: { toolId: run.toolCallId, type: "code_execution_20260120" } },
      };
      const nested = { ...run, providerOptions: fromRun, toolCallId: "srvtoolu_nested" };
      messages = [
        { role: "assistant", content: [run, { ...call, providerOptions: fromRun }, nested] },
        { role: "tool", content: [result] },
        { role: "assistant", content: [{ ...result, toolCallId: run.toolCallId }] },
        user,
      ];
    }
    if (kind === "provider-approval") {
      const asked = { ...call, providerExecuted: true, toolCallId: "mcp_call" };
      const request = {
        type: "tool-approval-request" as const,
        approvalId: "approval",
        toolCallId: asked.toolCallId,
      };
      messages = [{ role: "assistant", content: [asked, request, call] }, { role: "tool", content: [result] }, user];
    }
    const original = structuredClone(messages);
    expect(repairToolHistory({ messages, insertionIndex: 1 })).toEqual({
      messages: original,
      insertionIndex: 1,
    });
    expect(messages).toEqual(original);
  });

  it("closes a dangling provider call without local siblings unless the request still awaits it", () => {
    const search = { ...call, providerExecuted: true, toolCallId: "toolu_search" };
    const searching: ModelMessage = { role: "assistant", content: [search] };

    expect(repairToolHistory({ endsRequest: true, messages: [user, searching] }).messages).toEqual([user, searching]);
    expect(repairToolHistory({ messages: [searching, user] }).messages).toEqual([
      { role: "assistant", content: [{ ...search, providerExecuted: false }] },
      { role: "tool", content: [{ ...unknownResult, toolCallId: search.toolCallId }] },
      user,
    ]);
    expect(
      repairToolHistory({
        endsRequest: true,
        messages: [user, { role: "assistant", content: [call, search] }],
      }).messages,
    ).toEqual([
      user,
      { role: "assistant", content: [call, { ...search, providerExecuted: false }] },
      {
        role: "tool",
        content: [unknownResult, { ...unknownResult, toolCallId: search.toolCallId }],
      },
    ]);
  });

  it("closes a dangling provider call across split assistant messages without splicing between them", () => {
    const deferred = { ...call, providerExecuted: true, toolCallId: "srvtoolu_code" };
    const search = { ...call, providerExecuted: true, toolCallId: "srvtoolu_search" };
    const searchResult = { ...result, toolCallId: search.toolCallId };
    const split: ModelMessage[] = [
      { role: "assistant", content: [deferred, search, searchResult] },
      { role: "assistant", content: [call] },
      { role: "tool", content: [result] },
    ];

    expect(repairToolHistory({ endsRequest: true, messages: split }).messages).toEqual(split);

    const repaired = repairToolHistory({
      endsRequest: true,
      insertionIndex: 3,
      messages: [...split, user],
    });
    expect(repaired).toEqual({
      insertionIndex: 3,
      messages: [
        {
          role: "assistant",
          content: [{ ...deferred, providerExecuted: false }, search, searchResult],
        },
        { role: "assistant", content: [call] },
        {
          role: "tool",
          content: [result, { ...unknownResult, toolCallId: deferred.toolCallId }],
        },
        user,
      ],
    });
  });
});
