import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { closeSql, getSql } from "../../../infrastructure/persistence/index.js";
import { createSession, listMessages } from "../../session-runtime.js";
import { chatMessageMetadataSchema } from "../chat-ui-schema.js";
import { ToolCatalog } from "../tools/catalog.js";
import { createAgentRunResponse } from "./run.js";

for (const status of [429, 403]) {
  test(
    "Cloud publishes the committed model refusal once, HTTP " + status,
    {
      skip: process.env.RUNTIME_POSTGRES_INTEGRATION !== "1",
    },
    async (t) => {
      const provider = {
        id: "original",
        model: "model",
        accessToken: "test-token",
        baseUrl: "https://8.8.8.8/v1",
        contextWindow: 128000,
        maxOutputTokens: 256,
        supportsImageInput: false,
      };
      const session = await createSession({
        request_id: randomUUID(),
        provider_id: provider.id,
        model: provider.model,
      });
      t.after(async () => {
        await getSql()`DELETE FROM sessions WHERE id=${session.id}`;
        await closeSql();
      });
      const errorLog = t.mock.method(console, "error", () => undefined);
      const quota = status === 429;
      const call = t.mock.method(globalThis, "fetch", async () =>
        Response.json(
          quota
            ? { code: "USER_TOKEN_QUOTA_EXCEEDED", balance: { remainingTokens: 157290 }, message: "private diagnosis" }
            : { error: { type: "permission_error", message: "private diagnosis" } },
          { status },
        ),
      );
      const response = await createAgentRunResponse(
        session.id,
        [{ id: "user", role: "user", parts: [{ type: "text", text: "hello" }] }],
        {
          capabilities: {
            provider,
            skills: [],
            memories: [],
            media: { providers: [] },
            plugins: {
              schemaVersion: 1,
              snapshotId: "test",
              snapshotDigest: `sha256:${"0".repeat(64)}`,
              plugins: [],
              connectionGrants: [],
            },
          },
          expectedRevision: 0,
          requestId: randomUUID(),
          trigger: "submit-message",
          principal: { type: "user", id: "user" },
          source: { channel: "chat" },
        },
        new ToolCatalog(),
      );
      const stream = await response.text();
      assert.equal(call.mock.callCount(), 1, stream);
      assert.equal(errorLog.mock.callCount(), 0);
      assert.doesNotMatch(stream, /private diagnosis|test-token|data-model-retry/);
      const parts = stream
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)));
      const finish = parts.at(-1);
      assert.equal(finish?.type, "finish", stream);
      assert.equal(finish.finishReason, quota ? "other" : "error");
      const { notice } = chatMessageMetadataSchema.parse(finish.messageMetadata);
      assert.ok(notice);
      assert.equal(notice.code, quota ? "USER_TOKEN_QUOTA_EXCEEDED" : "model_request_rejected");
      assert.equal(notice.level, quota ? "warning" : "error");
      assert.match(notice.message, quota ? /157,290/ : /HTTP 403/);
      assert.deepEqual(
        parts.filter((part) => part.type === "error"),
        quota ? [] : [{ type: "error", errorText: notice.message }],
      );
      const assistant = (await listMessages(session.id)).at(-1);
      assert.equal(assistant?.status, "failed");
      assert.deepEqual(chatMessageMetadataSchema.parse(assistant?.content.metadata).notice, notice);
    },
  );
}
