import { type Chat } from "@ai-sdk/react";
import { render, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";

const sdk = vi.hoisted(() => ({ messages: [] as unknown[], status: "streaming" as const }));
const transcript = vi.hoisted(() => ({ snapshots: [] as unknown[][] }));

vi.mock("@ai-sdk/react", () => ({
  useChat: () => sdk,
}));

vi.mock("./ChatTranscript", () => ({
  ChatTranscript: ({ messages }: { messages: unknown[] }) => {
    transcript.snapshots.push(messages);
    return null;
  },
}));

import { ChatStreamContent } from "./ChatStream";

function messages(text: string, includeSecond = false): ChatUIMessage[] {
  return [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        { type: "steering-message", id: "first", parts: [{ type: "text", text: "earlier supplement" }] },
        ...(includeSecond
          ? [{ type: "steering-message" as const, id: "second", parts: [{ type: "text" as const, text: "next" }] }]
          : []),
        { type: "text", text, state: "streaming" },
      ],
    },
  ];
}

test("text deltas do not publish another pending-input delivery event", async () => {
  const onPendingInputsDelivered = vi.fn();
  const onStatusChange = vi.fn();
  sdk.messages = messages("first");
  const content = (loading: boolean) => (
    <ChatStreamContent
      chat={{} as Chat<ChatUIMessage>}
      conversationId="conversation"
      loading={loading}
      branches={[]}
      onStatusChange={onStatusChange}
      onPendingInputsDelivered={onPendingInputsDelivered}
    />
  );
  const view = render(content(false));
  await waitFor(() => expect(onPendingInputsDelivered).toHaveBeenCalledTimes(1));

  sdk.messages = messages("next delta");
  view.rerender(content(true));

  await waitFor(() => expect(onPendingInputsDelivered).toHaveBeenCalledTimes(1));

  sdk.messages = messages("last delta", true);
  view.rerender(content(false));
  await waitFor(() => expect(onPendingInputsDelivered).toHaveBeenCalledTimes(2));
  expect(onPendingInputsDelivered.mock.calls[1]?.[0]).toEqual(new Set(["first", "second"]));
});

test("tool input snapshots reach the transcript without a stale deferred commit", () => {
  const onStatusChange = vi.fn();
  const content = (loading: boolean) => (
    <ChatStreamContent
      chat={{} as Chat<ChatUIMessage>}
      conversationId="conversation"
      loading={loading}
      branches={[]}
      onStatusChange={onStatusChange}
    />
  );
  sdk.messages = [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "tool-bash",
          toolCallId: "bash",
          state: "input-streaming",
          input: { command: "ec" },
          rawInput: '{"command":"ec',
        },
      ],
    },
  ] satisfies ChatUIMessage[];
  const view = render(content(false));

  transcript.snapshots.length = 0;
  sdk.messages = [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "tool-bash",
          toolCallId: "bash",
          state: "input-streaming",
          input: { command: "echo ready" },
          rawInput: '{"command":"echo ready',
        },
      ],
    },
  ] satisfies ChatUIMessage[];
  view.rerender(content(true));

  expect(transcript.snapshots.length).toBeGreaterThan(0);
  expect(transcript.snapshots.every((snapshot) => snapshot === sdk.messages)).toBe(true);
});
