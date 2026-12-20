import type { UIMessage } from "ai";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@repo/api", () => ({
  authFetch: vi.fn(),
  conversationStreamUrl: (id: string, product = "chat") => `/api/${product}-server/conversations/${id}/stream`,
}));

import { createConversationTransport } from "./transport";

afterEach(() => vi.unstubAllGlobals());

function emptySseResponse() {
  return new Response("data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

test("the official transport request preserves operation identity and concurrency controls", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => emptySseResponse());
  const transport = createConversationTransport<UIMessage>("conversation", { product: "chat", fetch });
  const messages: UIMessage[] = [
    { id: "user", role: "user", parts: [{ type: "text", text: "question" }] },
    { id: "user-target", role: "user", parts: [{ type: "text", text: "edited" }] },
    { id: "newer-local", role: "user", parts: [{ type: "text", text: "do not submit me" }] },
  ];

  await transport.sendMessages({
    trigger: "submit-message",
    chatId: "conversation",
    messageId: "user-target",
    messages,
    abortSignal: undefined,
    body: {
      expected_revision: 7,
      request_id: "logical-request",
    },
  });

  const [, init] = fetch.mock.calls[0]!;
  expect(JSON.parse(String(init?.body))).toEqual({
    expected_revision: 7,
    request_id: "logical-request",
    id: "conversation",
    trigger: "submit-message",
    messageId: "user-target",
    message: messages[1],
  });
  expect(init?.credentials).toBe("include");
  expect(transport.resumeStreamIsReplay).toBe(true);
});

test.each(["canvas", "chat"] as const)("%s refuses assistant results on the message endpoint", async (product) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => emptySseResponse());
  const transport = createConversationTransport<UIMessage>("conversation", { product, fetch });
  await expect(
    transport.sendMessages({
      trigger: "submit-message",
      chatId: "conversation",
      messageId: "assistant",
      messages: [
        {
          id: "assistant",
          role: "assistant",
          parts: [
            {
              type: "dynamic-tool",
              toolName: "read_file",
              toolCallId: "call",
              state: "output-available",
              input: {},
              output: { ok: true },
            },
          ],
        },
      ],
      abortSignal: undefined,
    }),
  ).rejects.toThrow("需要用户消息");
  expect(fetch).not.toHaveBeenCalled();
  expect(transport.getPendingRequest()).toBeNull();
});

test("resume GET uses the same conversation stream resource as POST", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => emptySseResponse());
  const transport = createConversationTransport<UIMessage>("conversation", { product: "chat", fetch });

  const stream = await transport.reconnectToStream({
    chatId: "conversation",
    abortSignal: new AbortController().signal,
  });
  await stream?.cancel();

  expect(fetch).toHaveBeenCalledWith(
    "/api/chat-server/conversations/conversation/stream",
    expect.objectContaining({ method: "GET", credentials: "include" }),
  );
});

test("regeneration retains its target even though the SDK sends only the parent history", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => emptySseResponse());
  const transport = createConversationTransport<UIMessage>("conversation", { product: "chat", fetch });
  const messages: UIMessage[] = [{ id: "user", role: "user", parts: [{ type: "text", text: "question" }] }];

  await transport.sendMessages({
    trigger: "regenerate-message",
    chatId: "conversation",
    messageId: "old-assistant",
    messages,
    abortSignal: undefined,
    body: { expected_revision: 4, request_id: "regenerate-request" },
  });

  const [, init] = fetch.mock.calls[0]!;
  expect(JSON.parse(String(init?.body))).toMatchObject({
    trigger: "regenerate-message",
    messageId: "old-assistant",
    message: messages[0],
  });
});

test("an explicit retry preserves the entire original operation and request id", async () => {
  // Public HTTP origins expose getRandomValues, but not randomUUID.
  vi.stubGlobal("crypto", { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => emptySseResponse());
  let revision = 7;
  const transport = createConversationTransport<UIMessage>("conversation", {
    product: "chat",
    fetch,
    getExpectedRevision: () => revision,
  });
  const original = {
    trigger: "regenerate-message" as const,
    chatId: "conversation",
    messageId: "target",
    messages: [{ id: "user", role: "user" as const, parts: [{ type: "text" as const, text: "question" }] }],
    abortSignal: undefined,
    body: { client_context: "original" },
  };
  await transport.sendMessages(original);
  const first = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
  expect(first.request_id).toMatch(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/);
  revision = 9;
  transport.prepareRetry();
  await transport.sendMessages({
    ...original,
    trigger: "submit-message",
    messageId: "new-local",
    messages: [],
    body: { client_context: "changed" },
  });
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual(first);
  transport.clearPendingRequest();
  await transport.sendMessages(original);
  const next = JSON.parse(String(fetch.mock.calls[2]![1]?.body));
  expect(next.request_id).not.toBe(first.request_id);
  expect(next.expected_revision).toBe(9);
});

test("SDK edit keeps the new message id aligned between the local snapshot and wire", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => emptySseResponse());
  const transport = createConversationTransport<UIMessage>("conversation", { product: "chat", fetch });
  const edited: UIMessage = { id: "new-user", role: "user", parts: [{ type: "text", text: "edited" }] };
  await transport.sendMessages({
    trigger: "submit-message",
    chatId: "conversation",
    messageId: "old-user",
    messages: [edited],
    abortSignal: undefined,
  });
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toMatchObject({ messageId: "old-user", message: edited });
});

test("the official transport rejects structurally invalid UIMessage chunks", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () =>
      new Response('data: {"type":"not-a-ui-message-chunk"}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      }),
  );
  const transport = createConversationTransport<UIMessage>("conversation", { product: "chat", fetch });
  const stream = await transport.sendMessages({
    trigger: "submit-message",
    chatId: "conversation",
    messageId: "user",
    messages: [{ id: "user", role: "user", parts: [{ type: "text", text: "question" }] }],
    abortSignal: undefined,
  });
  await expect(async () => {
    for await (const _chunk of stream) {
      // Parsing itself is the assertion: invalid chunks must fail before reaching Chat.
    }
  }).rejects.toThrow();
});

test("Canvas submission and replay never go through Chat", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => emptySseResponse());
  const transport = createConversationTransport<UIMessage>("canvas-session", { product: "canvas", fetch });
  const response = await transport.sendMessages({
    chatId: "canvas-session",
    trigger: "submit-message",
    messageId: undefined,
    messages: [{ role: "user", id: "message", parts: [{ type: "text", text: "hello" }] }],
    abortSignal: undefined,
  });
  await response.cancel();
  const stream = await transport.reconnectToStream({ chatId: "canvas-session" });
  await stream?.cancel();
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual(
    ["POST", "GET"].map((method) => ["/api/canvas-server/conversations/canvas-session/stream", method]),
  );
});
