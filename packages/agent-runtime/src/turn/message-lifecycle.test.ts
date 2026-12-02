import assert from "node:assert/strict";
import test from "node:test";

import type { UIMessage } from "ai";

import {
  approvalRequestIdentity,
  applyToolApprovalResponse,
  finalizeInterruptedMessages,
  hasPendingToolApprovals,
  mergeClientContinuation,
} from "./message-lifecycle.js";

function approvalMessage(): UIMessage {
  return {
    id: "assistant",
    role: "assistant",
    parts: [
      {
        type: "dynamic-tool",
        toolName: "bash",
        toolCallId: "call-1",
        state: "approval-requested",
        input: { command: "touch result.txt" },
        approval: { id: "approval-1" },
      },
    ],
  } as UIMessage;
}

test("approval response performs one native transition without rewriting tool identity", () => {
  const original = approvalMessage();
  const updated = applyToolApprovalResponse([original], { approvalId: "approval-1", approved: true });

  assert.equal(hasPendingToolApprovals(updated), false);
  assert.deepEqual(updated[0]?.parts[0], {
    ...original.parts[0],
    state: "approval-responded",
    approval: { id: "approval-1", approved: true },
  });
  assert.equal((original.parts[0] as { state?: string } | undefined)?.state, "approval-requested");
});

test("approval response rejects stale and duplicate identities", () => {
  const message = approvalMessage();
  assert.throws(
    () => applyToolApprovalResponse([message], { approvalId: "missing", approved: true }),
    /不存在或已处理/,
  );
  assert.throws(
    () =>
      applyToolApprovalResponse([{ ...message, parts: [...message.parts, structuredClone(message.parts[0]!)] }], {
        approvalId: "approval-1",
        approved: false,
      }),
    /重复/,
  );
});

test("approval response resolves only the exact Codex-style waiter", () => {
  const first = approvalMessage();
  const second = {
    ...approvalMessage(),
    id: "assistant-2",
    parts: [
      {
        ...approvalMessage().parts[0],
        toolCallId: "call-2",
        approval: { id: "approval-2" },
      },
    ],
  } as UIMessage;

  const updated = applyToolApprovalResponse([first, second], {
    approvalId: "approval-2",
    approved: false,
  });

  assert.equal((updated[0]!.parts[0] as { state?: string }).state, "approval-requested");
  assert.deepEqual(updated[1]?.parts[0], {
    ...second.parts[0],
    state: "approval-responded",
    approval: { id: "approval-2", approved: false },
  });
});

test("approval response is one-shot and cannot resolve the same waiter twice", () => {
  const resolved = applyToolApprovalResponse([approvalMessage()], {
    approvalId: "approval-1",
    approved: true,
  });

  assert.throws(
    () => applyToolApprovalResponse(resolved, { approvalId: "approval-1", approved: false }),
    /不存在或已处理/,
  );
  assert.equal((resolved[0]!.parts[0] as { approval?: { approved?: boolean } }).approval?.approved, true);
});

test("approval response preserves the SDK's explicit optional reason field", () => {
  const updated = applyToolApprovalResponse([approvalMessage()], {
    approvalId: "approval-1",
    approved: true,
    reason: undefined,
  });

  assert.deepEqual(updated[0]?.parts[0], {
    ...approvalMessage().parts[0],
    state: "approval-responded",
    approval: { id: "approval-1", approved: true, reason: undefined },
  });
});

test("approval request identity excludes only SDK decision fields", () => {
  const request = {
    id: "approval-1",
    requestReason: "requires workspace access",
    descriptor: { command: "touch result.txt" },
  };

  assert.deepEqual(approvalRequestIdentity({ ...request, approved: true, reason: undefined }), request);
  assert.deepEqual(approvalRequestIdentity({ ...request, approved: false, reason: "not now" }), request);
  assert.notDeepEqual(
    approvalRequestIdentity({ ...request, approved: true, descriptor: { command: "rm -rf ." } }),
    approvalRequestIdentity(request),
  );
});

test("continuation uses the committed history while accepting one waiting approval", () => {
  const completed = {
    type: "dynamic-tool",
    toolName: "bash",
    toolCallId: "completed",
    state: "output-available",
    input: { command: "pwd" },
    output: { ok: true },
  } as const;
  const approval = approvalMessage().parts[0]!;
  const persisted = {
    id: "assistant",
    role: "assistant",
    parts: [completed, { type: "step-start" }, approval],
  } as UIMessage;
  const client = applyToolApprovalResponse([structuredClone(persisted)], {
    approvalId: "approval-1",
    approved: true,
  })[0]!;
  (client.parts[0] as { output: unknown }).output = { stale: true };

  const merged = mergeClientContinuation(persisted, client);

  assert.deepEqual(merged.parts[0], completed);
  assert.equal((merged.parts[2] as { state?: string }).state, "approval-responded");
});

test("one continuation resolves exactly one waiter", () => {
  const first = approvalMessage().parts[0]!;
  const second = {
    ...first,
    toolCallId: "call-2",
    approval: { id: "approval-2" },
  };
  const persisted = {
    id: "assistant",
    role: "assistant",
    parts: [first, second],
  } as UIMessage;
  const client = {
    ...persisted,
    parts: [
      { ...first, state: "approval-responded", approval: { id: "approval-1", approved: true } },
      { ...second, state: "approval-responded", approval: { id: "approval-2", approved: true } },
    ],
  } as UIMessage;

  assert.throws(() => mergeClientContinuation(persisted, client), /multiple tool calls/);
});

test("interruption preserves completed tools and terminalizes unfinished native parts", () => {
  const messages = finalizeInterruptedMessages(
    [
      {
        id: "assistant",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "bash",
            toolCallId: "done",
            state: "output-available",
            input: { command: "pwd" },
            output: { ok: true },
          },
          {
            type: "dynamic-tool",
            toolName: "bash",
            toolCallId: "pending",
            state: "approval-requested",
            input: { command: "rm result.txt" },
            approval: { id: "approval-2" },
          },
        ],
      } as UIMessage,
    ],
    "运行已中断",
  );

  assert.equal((messages[0]?.parts[0] as { state?: string } | undefined)?.state, "output-available");
  assert.deepEqual(messages[0]?.parts[1], {
    type: "dynamic-tool",
    toolName: "bash",
    toolCallId: "pending",
    state: "output-error",
    input: { command: "rm result.txt" },
    errorText: "运行已中断",
  });
});
