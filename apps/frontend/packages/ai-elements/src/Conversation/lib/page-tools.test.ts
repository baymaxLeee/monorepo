import { Chat } from "@ai-sdk/react";
import type { ChatTransport, UIMessageChunk } from "ai";
import { expect, test, vi } from "vitest";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
} from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "./chat-message";
import { PageToolSession, type ClientToolExecutor } from "./page-tools";

const call: Extract<UIMessageChunk, { type: "tool-input-available" }> = {
  type: "tool-input-available",
  toolCallId: "call",
  toolName: "act",
  input: { steps: [] },
  toolMetadata: { agent: { execution: "client", uiKind: "agent-ui" } },
};
const binding: InteractionPresentationBinding = {
  sourceSessionId: "session",
  assistantMessageId: "assistant",
  toolCallId: "call",
  interactionId: "interaction",
  subjectRevision: 1,
  idempotencyKey: "response",
  status: "open",
  request: { kind: "client-result", prompt: "Complete act in the client." },
};
function renderer(execute: ClientToolExecutor, resumeId = "assistant") {
  const page = new PageToolSession(execute);
  const stream = async () =>
    new ReadableStream<UIMessageChunk>({
      start(controller) {
        const chunks: UIMessageChunk[] = [{ type: "start", messageId: "assistant" }, call, call, { type: "finish" }];
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  const base: ChatTransport<ChatUIMessage> = {
    sendMessages: stream,
    reconnectToStream: async () =>
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: "start", messageId: resumeId });
          controller.enqueue(call);
          controller.enqueue({ ...call, toolCallId: "next", toolName: "query", input: {} });
          controller.enqueue({ type: "finish" });
          controller.close();
        },
      }),
  };
  const submit = vi.fn(async () => true);
  const interactionController: InteractionResponseController = {
    bindings: [],
    bindingsFor: () => [binding],
    responseStateFor: () => "idle",
    canSubmit: () => true,
    submit,
  };
  const chat = new Chat<ChatUIMessage>({
    transport: page.transport(base),
    onToolCall: ({ toolCall }) => {
      void page.respond(
        toolCall,
        toolCall.toolCallId === "call"
          ? binding
          : {
              ...binding,
              assistantMessageId: resumeId,
              toolCallId: toolCall.toolCallId,
              interactionId: "next-interaction",
            },
        interactionController,
      );
    },
  });
  return { chat, page, submit };
}

test("only the originating page executes a live call, even with duplicate chunks and a second renderer", async () => {
  const execute = vi.fn(async () => "done");
  const owner = renderer(execute);
  const observer = renderer(execute);
  await Promise.all([owner.chat.sendMessage({ text: "change it" }), observer.chat.resumeStream()]);
  expect(execute).toHaveBeenCalledOnce();
  expect(owner.submit).toHaveBeenCalledWith(binding, { data: { ok: true, status: "completed", data: "done" } });
  expect(observer.submit).not.toHaveBeenCalled();
  expect(observer.chat.messages.at(-1)?.parts).toContainEqual(expect.objectContaining({ toolCallId: "call" }));
});

test("a stopped page drops a late result", async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  const execute = vi.fn<ClientToolExecutor>(() => pending);
  const owner = renderer(execute);
  await owner.chat.sendMessage({ text: "change it" });
  owner.page.stop();
  expect(execute.mock.calls[0]?.[2].signal.aborted).toBe(true);
  finish("late");
  await pending;
  expect(owner.submit).not.toHaveBeenCalled();
});

test.each([
  ["same turn", "assistant", false, 2],
  ["different turn", "successor", false, 1],
  ["stopped page", "assistant", true, 1],
] as const)(
  "only the submitting page runs a new call after the first tool parks (%s)",
  async (_, resumeId, stopped, count) => {
    const execute = vi.fn(async () => "done");
    const owner = renderer(execute, resumeId);
    await owner.chat.sendMessage({ text: "change it" });
    if (stopped) owner.page.stop();
    await owner.chat.resumeStream();
    await owner.chat.resumeStream();
    expect(execute).toHaveBeenCalledTimes(count);
    expect(owner.submit).toHaveBeenCalledTimes(count);
    if (count === 2) expect(execute).toHaveBeenLastCalledWith("query", {}, expect.anything());
  },
);
