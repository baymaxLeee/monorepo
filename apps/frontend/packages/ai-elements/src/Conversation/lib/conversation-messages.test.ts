import { type ConversationMessage } from "@repo/api/chat";
import { expect, test } from "vitest";

import { validateConversationMessages } from "./conversation-messages";

test("hydration accepts empty history and native user or assistant messages without metadata", async () => {
  expect(await validateConversationMessages([])).toEqual([]);
  for (const role of ["user", "assistant"] as const) {
    const stored = {
      id: role,
      role,
      content: { parts: [{ type: "text", text: "hello" }] },
    } as unknown as ConversationMessage;
    expect(await validateConversationMessages([stored])).toMatchObject([
      { id: role, role, parts: stored.content.parts },
    ]);
  }
});

test("hydration preserves authoritative Turn timing and the Desktop model identifier limit", async () => {
  const stored = {
    id: "assistant",
    role: "assistant",
    content: {
      version: 2,
      parts: [{ type: "text", text: "done" }],
      metadata: {
        runId: "turn",
        providerId: "provider",
        model: "m".repeat(200),
        status: "completed",
        historyRevision: 1,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:05.000Z",
        durationMs: 4321,
      },
    },
  } as unknown as ConversationMessage;

  expect(await validateConversationMessages([stored])).toMatchObject([
    {
      id: "assistant",
      metadata: {
        model: "m".repeat(200),
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:05.000Z",
        durationMs: 4321,
      },
    },
  ]);
});

test("hydration rejects malformed native parts and unregistered business data", async () => {
  for (const part of [
    { type: "text", text: 42 },
    { type: "data-unknown", data: {} },
  ]) {
    const stored = { id: "user", role: "user", content: { parts: [part] } } as unknown as ConversationMessage;
    await expect(validateConversationMessages([stored])).rejects.toThrow();
  }
});
