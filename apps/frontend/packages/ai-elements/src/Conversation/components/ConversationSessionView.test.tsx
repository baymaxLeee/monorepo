import { type Chat } from "@ai-sdk/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderUI, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createRef, useState } from "react";
import { expect, test, vi } from "vitest";

import {
  type InteractionPresentationBinding,
  type InteractionResponseController,
  type SubmitInteractionResponse,
  useInteractionResponseController,
} from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "../lib/chat-message";
import { ChatTestHost } from "../test/render";
import { ChatActivePlan } from "./ChatActivePlan";
import type { ActiveTodoList } from "./ChatPlanState";

vi.mock("@repo/api/chat", async (load) => ({ ...(await load()), listMessageFeedback: async () => ({ ratings: {} }) }));

vi.mock("./ChatStream", () => ({
  ChatStream: ({
    interactionController,
    onActivePlanChange,
  }: {
    interactionController: InteractionResponseController;
    onActivePlanChange: (plan: ActiveTodoList) => void;
  }) => {
    const [delta, setDelta] = useState(0);
    return (
      <>
        <button
          type="button"
          onClick={() =>
            onActivePlanChange({
              toolCallId: "1",
              todos: [{ id: "1", content: "核对结果", status: "running" }],
            })
          }
        >
          发布计划
        </button>
        <button type="button" onClick={() => setDelta((current) => current + 1)}>
          流式正文 {delta}
        </button>
        <button
          type="button"
          onClick={() => {
            const binding = interactionController.bindingsFor("assistant", "ask")[0];
            if (binding)
              void interactionController.submit(binding, {
                data: { answers: { scope: { answers: ["云端"] } } },
              });
          }}
        >
          回答客户端工具
        </button>
        <button
          type="button"
          onClick={() => {
            const binding = interactionController.bindingsFor("assistant", "approval")[0];
            if (binding?.approvalOptions)
              void interactionController.submit(binding, { optionId: binding.approvalOptions.acceptOptionId });
          }}
        >
          回答工具授权
        </button>
      </>
    );
  },
}));

import { ConversationSessionView } from "./ConversationSessionView";

function render(element: ReactElement) {
  const client = new QueryClient();
  return renderUI(element, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <ChatTestHost>{children}</ChatTestHost>
      </QueryClientProvider>
    ),
  });
}

function InteractionSessionView({
  bindings,
  submitInteractionResponse,
}: {
  bindings: readonly InteractionPresentationBinding[];
  submitInteractionResponse: SubmitInteractionResponse;
}) {
  const interactionController = useInteractionResponseController({
    conversationId: "conversation",
    bindings,
    submitInteractionResponse,
  });
  return (
    <ConversationSessionView
      feedbackStore={{ list: async () => ({ ratings: {} }), set: async () => {} }}
      host={{ kind: "cloud", submitInteractionResponse }}
      title="会话"
      chat={{} as Chat<ChatUIMessage>}
      interactionController={interactionController}
      conversationId="conversation"
      loading={false}
      branches={[]}
      scrollRef={createRef()}
      onStatusChange={vi.fn()}
      composer={() => <div>输入区</div>}
    />
  );
}

test("steering, settings, compaction and the collapsed todo survive transcript updates together", () => {
  render(
    <ConversationSessionView
      feedbackStore={{ list: async () => ({ ratings: {} }), set: async () => {} }}
      host={{ kind: "cloud", submitInteractionResponse: vi.fn(async () => {}) }}
      title="会话"
      chat={{} as Chat<ChatUIMessage>}
      conversationId="conversation"
      loading={false}
      branches={[]}
      pendingInputs={[{ id: "pending", text: "继续梳理", mode: "follow-up", state: "accepted" }]}
      runtimeStatus={{ settingsPending: true, contextCompaction: { state: "started", phase: "history" } }}
      scrollRef={createRef()}
      onStatusChange={vi.fn()}
      composer={(plan) => <footer>{plan && <ChatActivePlan plan={plan} />}输入区</footer>}
    />,
  );

  const pendingRow = screen.getByLabelText("待发送消息");
  expect(pendingRow.classList.contains("justify-start")).toBe(true);
  expect(pendingRow.querySelector(".border-dashed")?.textContent).toContain("继续梳理");
  expect(pendingRow.querySelector(".border-dashed")?.classList.contains("max-w-full")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "发布计划" }));
  const todo = screen.getByRole("button", { name: /计划：核对结果/ });
  expect(todo.getAttribute("aria-expanded")).toBe("false");
  const runtimeStatus = screen.getByRole("status");
  expect(pendingRow.closest('[data-slot="conversation-virtual-viewport"]')).toBeNull();
  expect(runtimeStatus.textContent).toContain("配置已更新，将在下次模型调用时生效");
  expect(runtimeStatus.textContent).toContain("正在压缩历史消息");
  expect(runtimeStatus.querySelectorAll("p")).toHaveLength(2);

  fireEvent.click(screen.getByRole("button", { name: "流式正文 0" }));

  expect(screen.getByLabelText("待发送消息")).toBe(pendingRow);
  expect(screen.getByRole("status")).toBe(runtimeStatus);
  expect(screen.getByRole("button", { name: /计划：核对结果/ })).toBe(todo);
  expect(todo.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("button", { name: "流式正文 1" })).toBeTruthy();
});

test("submits client answers and approvals through the shared Interaction port", async () => {
  const submitInteractionResponse = vi.fn(async () => {});
  render(
    <InteractionSessionView
      bindings={[
        {
          sourceSessionId: "session",
          assistantMessageId: "assistant",
          toolCallId: "ask",
          interactionId: "question",
          subjectRevision: 2,
          idempotencyKey: "question-response",
          status: "open",
          request: { kind: "question", prompt: "Continue?" },
        },
        {
          sourceSessionId: "session",
          assistantMessageId: "assistant",
          toolCallId: "approval",
          interactionId: "approval-interaction",
          subjectRevision: 4,
          idempotencyKey: "approval-response",
          status: "open",
          request: { kind: "approval", prompt: "Allow?" },
          approvalOptions: { acceptOptionId: "allow", declineOptionId: "deny" },
        },
      ]}
      submitInteractionResponse={submitInteractionResponse}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "回答客户端工具" }));
  await waitFor(() =>
    expect(submitInteractionResponse).toHaveBeenCalledWith({
      sourceSessionId: "session",
      interactionId: "question",
      subjectRevision: 2,
      idempotencyKey: "question-response",
      value: { data: { answers: { scope: { answers: ["云端"] } } } },
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "回答工具授权" }));
  await waitFor(() =>
    expect(submitInteractionResponse).toHaveBeenCalledWith({
      sourceSessionId: "session",
      interactionId: "approval-interaction",
      subjectRevision: 4,
      idempotencyKey: "approval-response",
      value: { optionId: "allow" },
    }),
  );
});
