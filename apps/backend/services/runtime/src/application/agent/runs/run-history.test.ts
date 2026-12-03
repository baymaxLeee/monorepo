import assert from "node:assert/strict";
import test from "node:test";

import type { Message } from "../../session-runtime.js";
import {
  finalizeAfterAgentDisposal,
  isStoredResponseLineageCurrent,
  persistedMessagesToModelUiMessages,
  removeStoredResponseReferences,
} from "./run.js";

test("disposal failure is passed to journal finalization instead of dropping generated output", async () => {
  const disposalError = new Error("snapshot failed: sandbox no longer exists");
  const generatedParts = [{ type: "text", text: "already generated" }];
  let persisted: unknown[] | null = null;

  const settled = await finalizeAfterAgentDisposal({
    dispose: async () => {
      throw disposalError;
    },
    finalize: async (error) => {
      assert.equal(error, disposalError);
      persisted = generatedParts;
      return { status: "failed" as const };
    },
  });

  assert.equal(settled.disposalError, disposalError);
  assert.deepEqual(persisted, generatedParts);
  assert.deepEqual(settled.finalized, { status: "failed" });
});

test("explicit cancellation disposes host resources before settling the Session Turn", async () => {
  const events: string[] = [];
  const settled = await finalizeAfterAgentDisposal({
    dispose: async () => {
      events.push("dispose");
    },
    finalize: async (error) => {
      assert.equal(error, null);
      events.push("cancel");
      return { status: "cancelled" as const };
    },
  });

  assert.deepEqual(events, ["dispose", "cancel"]);
  assert.deepEqual(settled, { disposalError: null, finalized: { status: "cancelled" } });
});

function message(id: string, role: Message["role"], status: Message["status"]): Message {
  return {
    id,
    session_id: "session",
    role,
    status,
    content: { version: 2, parts: [{ type: "text", text: id }] },
    parent_message_id: null,
    branch_index: 0,
    created_at: "2026-10-28T00:00:00Z",
  };
}

test("failed assistant output is excluded from subsequent model context", () => {
  const projected = persistedMessagesToModelUiMessages([
    message("first", "user", "ok"),
    message("broken", "assistant", "failed"),
    message("retry", "user", "ok"),
  ]);
  assert.deepEqual(
    projected.map(({ id }) => id),
    ["first", "retry"],
  );
});

test("full history replay removes stored response item references and opaque provider compaction", () => {
  const [projected] = removeStoredResponseReferences(
    [
      {
        id: "assistant",
        role: "assistant",
        parts: [
          {
            type: "text",
            text: "done",
            providerMetadata: { openai: { itemId: "msg_previous" } },
          },
          {
            type: "custom",
            kind: "openai.compaction",
            providerMetadata: {
              openai: { type: "compaction", itemId: "cmp_previous", encryptedContent: "opaque" },
            },
          },
        ],
      },
    ],
    (part) => part.type === "custom" && part.kind === "openai.compaction",
  );
  assert.deepEqual(projected?.parts, [{ type: "text", text: "done" }]);
});

test("stored response lineage must be the immediate journal predecessor", () => {
  const messages: Parameters<typeof isStoredResponseLineageCurrent>[0] = [
    { id: "user-a", role: "user", parts: [{ type: "text", text: "a" }] },
    { id: "assistant-a", role: "assistant", parts: [{ type: "text", text: "a" }] },
    { id: "user-b", role: "user", parts: [{ type: "text", text: "b" }] },
    { id: "assistant-b", role: "assistant", parts: [{ type: "text", text: "b" }] },
    { id: "user-c", role: "user", parts: [{ type: "text", text: "c" }] },
  ];

  assert.equal(isStoredResponseLineageCurrent([...messages], "assistant-a"), false);
  assert.equal(isStoredResponseLineageCurrent([...messages], "assistant-b"), true);
  assert.equal(isStoredResponseLineageCurrent(messages.slice(0, -1), "assistant-b"), true);
  assert.equal(
    isStoredResponseLineageCurrent(
      [...messages, { id: "user-d", role: "user", parts: [{ type: "text", text: "d" }] }],
      "assistant-b",
    ),
    true,
  );
});
