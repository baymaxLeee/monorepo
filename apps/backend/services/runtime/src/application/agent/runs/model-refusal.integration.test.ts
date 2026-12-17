import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { chatDataPartSchemas, chatMessageMetadataSchema } from "@repo/runtime-core";
import { DefaultChatTransport, type UIMessageChunk } from "ai";

import { runs as runsService } from "../../../bootstrap/runs.js";
import { sessions as sessionsService } from "../../../bootstrap/sessions.js";
import { createTurnHost } from "../../../bootstrap/turn-host.js";
import { closeSql, getSql } from "../../../infrastructure/persistence/index.js";

const { createAgentRunResponse } = runsService;
const { createSession, listMessages } = sessionsService;

for (const failure of ["quota", "forbidden", "rate-limit", "interrupted", "eof"] as const) {
  test(
    "Cloud publishes the committed model diagnosis once: " + failure,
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
      const quota = failure === "quota";
      const exhausted = failure === "rate-limit";
      const call = t.mock.method(globalThis, "fetch", async () => {
        if (failure === "interrupted" || failure === "eof") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const event of [
                {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { type: "message", id: "msg", role: "assistant", content: [] },
                },
                { type: "response.output_text.delta", item_id: "msg", output_index: 0, delta: "partial" },
              ])
                controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"));
              if (failure === "eof") controller.close();
              else
                setImmediate(() =>
                  controller.error(Object.assign(new Error("private diagnosis"), { code: "ECONNRESET" })),
                );
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json(
          quota
            ? { code: "USER_TOKEN_QUOTA_EXCEEDED", balance: { remainingTokens: 157290 }, message: "private diagnosis" }
            : { error: { type: exhausted ? "rate_limit_error" : "permission_error", message: "private diagnosis" } },
          { status: failure === "forbidden" ? 403 : 429, headers: { "retry-after": "0" } },
        );
      });
      const response = await createAgentRunResponse(
        session.id,
        [{ id: "user", role: "user", parts: [{ type: "text", text: "hello" }] }],
        {
          capabilities: {
            provider,
            skills: [],
            memories: [],
            toolGrant: "test-grant",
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
        createTurnHost(),
      );
      const stream = await response.clone().text();
      assert.equal(call.mock.callCount(), exhausted ? 6 : 1, stream);
      assert.equal(errorLog.mock.callCount(), 0);
      assert.doesNotMatch(stream, /private diagnosis|test-token/);
      const transport = new DefaultChatTransport({ fetch: async () => response });
      const chunks = await transport.sendMessages({
        chatId: session.id,
        trigger: "submit-message",
        messages: [],
        messageId: undefined,
        abortSignal: undefined,
      });
      const parts: UIMessageChunk[] = [];
      for await (const chunk of chunks) parts.push(chunk);
      const finish = parts.at(-1);
      assert.equal(finish?.type, "finish", stream);
      assert.equal(finish.finishReason, quota ? "other" : "error");
      const { notice } = chatMessageMetadataSchema.parse(finish.messageMetadata);
      assert.ok(notice);
      const [code, pattern] = (
        {
          quota: ["USER_TOKEN_QUOTA_EXCEEDED", /157,290/],
          forbidden: ["model_request_rejected", /HTTP 403/],
          "rate-limit": ["model_retry_exhausted", /限流（HTTP 429）.*重试上限（5 次）/],
          interrupted: ["model_connection_failed", /连接被重置.*未自动重试/],
          eof: ["model_connection_failed", /响应流提前中断.*未自动重试/],
        } as const
      )[failure];
      assert.equal(notice.code, code);
      assert.deepEqual(
        parts.flatMap((part) => {
          if (part.type !== "data-model-retry") return [];
          assert.equal(part.transient, true);
          return [chatDataPartSchemas["model-retry"].parse(part.data).state];
        }),
        exhausted ? ["retrying", "retrying", "retrying", "retrying", "retrying", "failed"] : [],
      );
      if (!quota) {
        const metadata = parts.at(-3);
        assert.equal(metadata?.type, "message-metadata");
        assert.deepEqual(chatMessageMetadataSchema.parse(metadata.messageMetadata).notice, notice);
      }
      assert.equal(notice.level, quota ? "warning" : "error");
      assert.match(notice.message, pattern);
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
