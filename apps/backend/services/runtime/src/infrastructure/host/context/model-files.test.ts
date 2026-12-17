import assert from "node:assert/strict";
import test from "node:test";

import { InnerApiError } from "@backend/inner-api/client";
import { convertToModelMessages, type UIMessage } from "ai";

import type { SessionFile } from "../../../application/session-file.js";
import { transformFilePartsForModel } from "./model-files.js";

const context = {
  sessionId: "session",
  supportsImageInput: true,
  signal: new AbortController().signal,
};
const fileUrl = "/api/chat-server/sessions/session/files/file/content";

test("assistant files and reasoning files replay through the real SDK without changing the journal", async () => {
  const messages: UIMessage[] = [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: fileUrl,
          filename: "result.png",
          providerMetadata: { test: { itemId: "item" } },
        },
        { type: "reasoning-file", mediaType: "image/png", url: fileUrl },
      ],
    },
  ];
  const journal = structuredClone(messages);
  let reads = 0;
  const projected = await transformFilePartsForModel(
    messages,
    context,
    async (readContext, source, maxDim) => {
      assert.equal(readContext.sessionId, context.sessionId);
      assert.equal(readContext.signal, context.signal);
      assert.equal(source.id, "file");
      assert.equal(maxDim, 1536);
      reads++;
      return { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" };
    },
    async () => ({ ...file, mime_type: "image/png" }),
  );
  assert.equal(reads, 1);
  assert.deepEqual(messages, journal);
  const model = await convertToModelMessages(projected);
  assert.equal(model[0]?.role, "assistant");
  assert.equal(model[0]?.content.length, 2);
  assert.deepEqual(projected[0]?.parts[0], { ...messages[0]!.parts[0], url: "data:image/png;base64,AQID" });
});

test("user-controlled provider references are rejected before SDK model projection", async () => {
  const messages: UIMessage[] = [
    {
      id: "user",
      role: "user",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: fileUrl,
          providerReference: { provider: "untrusted-reference" },
        },
      ],
    },
  ];
  await assert.rejects(
    transformFilePartsForModel(messages, context, async () => {
      assert.fail("untrusted provider references must not bypass the authorized document read");
    }),
    /provider reference/,
  );
});

const file: SessionFile = {
  id: "file",
  session_id: "session",
  title: "note.txt",
  filename: "note.txt",
  workspace_path: "/workspace/sources/attachments/transfer/note.txt",
  workspace_state: "live",
  path_generation: 1,
  mime_type: "text/plain",
  size: 5,
  asset_id: "asset",
  revision_id: "revision",
  sha256: "sha",
  editable: false,
  edit_max_bytes: 100,
  etag: "etag",
  last_writer: { type: "user", id: "user" },
  created_at: "",
  updated_at: "",
};
test("user files are resolved in scope, read through workspace tools, and kept as native parts in history", async () => {
  const messages: UIMessage[] = [
    { id: "user", role: "user", parts: [{ type: "file", mediaType: "image/png", url: fileUrl }] },
  ];
  const projected = await transformFilePartsForModel(messages, context, undefined, undefined, async (id, fileId) => {
    assert.equal(id, "session");
    assert.equal(fileId, "file");
    return file;
  });
  const part = projected[0]?.parts[0];
  assert.ok(part?.type === "text");
  assert.match(part.text, /sources\/attachments\/transfer\/note.txt/);
  assert.equal(messages[0]?.parts[0]?.type, "file");
  await assert.rejects(
    transformFilePartsForModel(messages, context, undefined, undefined, async () => {
      throw new Error("denied");
    }),
    /denied/,
  );
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(transformFilePartsForModel(messages, { ...context, signal: abort.signal }), {
    name: "AbortError",
  });
});
test("model image input reads the authorized attachment revision and retains the stable replay reference", async () => {
  const messages: UIMessage[] = [
    { id: "user", role: "user", parts: [{ type: "file", mediaType: "image/png", url: fileUrl }] },
  ];
  const result = await transformFilePartsForModel(
    messages,
    context,
    async (readContext, source, maxDim) => {
      assert.equal(source.revision_id, "revision");
      assert.equal(maxDim, 1536);
      assert.equal(readContext.signal, context.signal);
      return { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/jpeg" };
    },
    undefined,
    async () => ({ ...file, mime_type: "image/png" }),
  );
  const [reference, projectedImage] = result[0]?.parts ?? [];
  assert.ok(reference?.type === "text");
  assert.match(reference.text, /sources\/attachments\/transfer\/note.txt/);
  assert.deepEqual(projectedImage, { type: "file", url: "data:image/jpeg;base64,AQID", mediaType: "image/jpeg" });
  const original = messages[0]?.parts[0];
  assert.ok(original?.type === "file");
  assert.equal(original.url, fileUrl);
});
test("assistant session files read exact Storage bytes without Knowledge", async () => {
  const messages: UIMessage[] = [
    { id: "assistant", role: "assistant", parts: [{ type: "file", mediaType: "text/plain", url: fileUrl }] },
  ];
  const projected = await transformFilePartsForModel(
    messages,
    context,
    async (_readContext, source, maxDim) => {
      assert.equal(source.id, "file");
      assert.equal(maxDim, undefined);
      return { bytes: new TextEncoder().encode("saved"), mimeType: "text/plain" };
    },
    async () => file,
  );
  const projectedPart = projected[0]?.parts[0];
  assert.equal(projectedPart?.type, "file");
  assert.equal((projectedPart as { url?: string }).url, "data:text/plain;base64,c2F2ZWQ=");
});

test("an unsupported image derivative leaves the original available to workspace tools", async () => {
  const messages: UIMessage[] = [
    { id: "user", role: "user", parts: [{ type: "file", mediaType: "image/svg+xml", url: fileUrl }] },
  ];
  const resolve = async () => ({ ...file, mime_type: "image/svg+xml" });
  const project = (code: number) =>
    transformFilePartsForModel(
      messages,
      context,
      async () => {
        throw new InnerApiError(code, "variant unavailable");
      },
      undefined,
      resolve,
    );
  const projected = await project(3);
  const part = projected[0]?.parts[0];
  assert.ok(part?.type === "text");
  assert.match(part.text, /sources\/attachments\/transfer\/note.txt/);
  await assert.rejects(project(14), /variant unavailable/);
});

test("steering history resolves nested files as authorized user attachments in their original order", async () => {
  const note = { type: "file" as const, mediaType: "text/plain", url: fileUrl, filename: "note.txt" };
  const parts = [{ type: "text" as const, text: "read this" }, note];
  const journal: UIMessage[] = [
    { id: "answer", role: "assistant", parts: [{ type: "steering-message", id: "supplement", parts }] },
  ];
  const replay = await transformFilePartsForModel(
    journal,
    context,
    undefined,
    async () => assert.fail("assistant file lookup"),
    async () => file,
  );
  const model = await convertToModelMessages(replay);
  assert.equal(model[0]?.role, "user");
  assert.match(JSON.stringify(model[0]?.content), /read this.*sources\/attachments\/transfer\/note.txt/);
  assert.deepEqual(journal[0]?.parts, [{ type: "steering-message", id: "supplement", parts }]);
});
