import assert from "node:assert/strict";
import test from "node:test";

import type { Message } from "../../session-runtime.js";
import { persistedMessagesToModelUiMessages } from "./run.js";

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
