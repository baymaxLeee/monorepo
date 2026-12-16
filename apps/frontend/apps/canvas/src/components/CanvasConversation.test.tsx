import type * as CanvasAPI from "@repo/api/canvas";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { createCanvasBridge } from "../pages/studio/agent/bridge";
import { CanvasConversation } from "./CanvasConversation";

const requests = vi.hoisted(() => ({ lookup: vi.fn(), start: vi.fn() }));
vi.mock("@repo/api/canvas", async (original) => ({
  ...(await original<typeof CanvasAPI>()),
  canvasGetAssistant: requests.lookup,
  canvasStartAssistant: requests.start,
}));
vi.mock("@repo/ai-elements/conversation/hooks/useChatModels", () => ({
  useChatModels: () => ({ models: [{ id: "provider", model: "model", is_default: true }] }),
}));
vi.mock("@repo/ai-elements/conversation/components/ChatPromptInput", () => ({
  ChatPromptInput: ({ onSubmit }: { onSubmit: (input: unknown) => void }) => (
    <button onClick={() => onSubmit({ text: "hello", segments: [{ type: "text", text: "hello" }], tokens: [] })}>
      提交
    </button>
  ),
}));
vi.mock("@repo/ai-elements/conversation", async () => {
  const { ConversationProductContext, useConversationProduct } =
    await import("@repo/ai-elements/conversation/lib/product");
  const { prepareCloudConversationRequest } = await import("@repo/ai-elements/conversation/lib/prepare-cloud-request");
  return {
    ConversationProductContext,
    prepareCloudConversationRequest,
    ChatWorkspacePanel: () => null,
    ChatSession: ({
      conversationId,
      externalRequest,
    }: {
      conversationId: string;
      externalRequest?: { parts: { text: string }[] };
    }) => {
      const { product } = useConversationProduct();
      return (
        <div>
          {product}/{conversationId}/{externalRequest?.parts[0]?.text ?? "history"}
        </div>
      );
    },
  };
});

test("opening an empty canvas only reads, the first submit binds once, reopening resumes without sending", async () => {
  requests.lookup.mockResolvedValueOnce({}).mockResolvedValue({ id: "session" });
  requests.start.mockResolvedValue({ id: "session" });
  const client = new QueryClient();
  const open = () =>
    render(
      <QueryClientProvider client={client}>
        <CanvasConversation projectId="project" canvasId="canvas" page={createCanvasBridge()} />
      </QueryClientProvider>,
    );
  const first = open();
  const submit = await screen.findByText("提交");
  expect(requests.start).not.toHaveBeenCalled();
  fireEvent.click(submit);
  fireEvent.click(submit);
  await waitFor(() => expect(requests.start).toHaveBeenCalledTimes(1));
  expect(requests.start).toHaveBeenCalledWith(
    "project",
    "canvas",
    { provider_id: "provider", reasoning_effort: "medium", authorization_mode: "ask-for-approval" },
    expect.anything(),
  );
  await screen.findByText("canvas/session/hello");
  first.unmount();
  open();
  await screen.findByText("canvas/session/history");
  expect(requests.start).toHaveBeenCalledTimes(1);
  expect(requests.lookup).toHaveBeenCalledTimes(2);
});
