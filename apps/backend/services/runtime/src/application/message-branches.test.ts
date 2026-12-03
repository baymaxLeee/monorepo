import assert from "node:assert/strict";
import test from "node:test";

import { hasKnowledgeSourceReference, type Message } from "./session-runtime.js";

function message(id: string, parent: string | null, branchIndex: number, created: number): Message {
  return {
    id,
    session_id: "session",
    role: id.startsWith("a") ? "assistant" : "user",
    content: { version: 2, parts: [{ type: "text", text: id }] },
    status: "ok",
    parent_message_id: parent,
    branch_index: branchIndex,
    created_at: `2026-11-10T00:00:0${created}.000Z`,
  };
}

test("document delivery requires an explicit knowledge source resolver relationship in the journal", () => {
  const source = message("a-source", null, 0, 0);
  source.content = {
    version: 2,
    parts: [
      {
        type: "source-document",
        sourceId: "knowledge-document",
        title: "Knowledge",
        mediaType: "application/pdf",
        providerMetadata: { chat: { resolver: "knowledge-document" } },
      },
      {
        type: "source-document",
        sourceId: "provider-document",
        title: "Provider",
        mediaType: "application/pdf",
      },
    ],
  };

  assert.equal(hasKnowledgeSourceReference([source], "knowledge-document"), true);
  assert.equal(hasKnowledgeSourceReference([source], "provider-document"), false);
  assert.equal(hasKnowledgeSourceReference([source], "guessed-document"), false);
});
