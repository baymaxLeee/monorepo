import { type Chat } from "@ai-sdk/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderUI, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createRef, useState } from "react";
import { expect, test, vi } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";
import { ChatActivePlan } from "./ChatActivePlan";
import type { ActiveTodoList } from "./ChatPlanState";

vi.mock("@repo/api/chat", async (load) => ({ ...(await load()), listMessageFeedback: async () => ({ ratings: {} }) }));

vi.mock("./ChatStream", () => ({
  ChatStream: ({
    onAnswerClientTool,
    onToolApproval,
    onActivePlanChange,
  }: {
    onAnswerClientTool: (toolName: string, toolCallId: string, output: unknown) => void;
    onToolApproval: (id: string, approved: boolean) => void;
    onActivePlanChange: (plan: ActiveTodoList) => void;
  }) => {
    const [delta, setDelta] = useState(0);
    return (
      <>
        <button
          type="button"
          onClick={() =>
            onActivePlanChange({
              revision: "1",
              todos: [{ id: "1", content: "核对结果", status: "in_progress" }],
              deliverableCompletion: { artifact: [], image: [], video: [] },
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
          onClick={() => onAnswerClientTool("ask_user", "ask", { answers: { scope: { answers: ["云端"] } } })}
        >
          回答客户端工具
        </button>
        <button type="button" onClick={() => onToolApproval("approval", true)}>
          回答工具授权
        </button>
      </>
    );
  },
}));

import { ChatRuntimeStatus } from "./ChatRuntimeStatus";
import { ConversationSessionView } from "./ConversationSessionView";

function render(element: ReactElement) {
  const client = new QueryClient();
  return renderUI(element, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

test("steering, settings, compaction and the collapsed todo survive transcript updates together", () => {
  const pending = { current: false };
  render(
    <ConversationSessionView
      feedbackMode="cloud"
      title="会话"
      chat={{} as Chat<ChatUIMessage>}
      clientToolContinuation={{ canContinue: () => true, pending }}
      conversationId="conversation"
      loading={false}
      branches={[]}
      pendingInputs={[{ id: "pending", text: "继续梳理", mode: "follow-up", state: "accepted" }]}
      issue={<ChatRuntimeStatus settingsPending contextCompaction={{ state: "started", phase: "history" }} />}
      scrollRef={createRef()}
      onStatusChange={vi.fn()}
      composer={(plan) => <footer>{plan && <ChatActivePlan plan={plan} />}输入区</footer>}
    />,
  );

  const pendingRow = screen.getByLabelText("待发送消息");
  fireEvent.click(screen.getByRole("button", { name: "发布计划" }));
  const todo = screen.getByRole("button", { name: /计划：核对结果/ });
  expect(todo.getAttribute("aria-expanded")).toBe("false");
  const runtimeStatus = screen.getByRole("status");
  expect(pendingRow.closest('[data-slot="conversation-virtual-viewport"]')).toBeNull();
  expect(runtimeStatus.textContent).toContain("配置已更新，将在下次模型调用时生效");
  expect(runtimeStatus.textContent).toContain("正在压缩较早的会话历史");
  expect(runtimeStatus.querySelectorAll("p")).toHaveLength(2);

  fireEvent.click(screen.getByRole("button", { name: "流式正文 0" }));

  expect(screen.getByLabelText("待发送消息")).toBe(pendingRow);
  expect(screen.getByRole("status")).toBe(runtimeStatus);
  expect(screen.getByRole("button", { name: /计划：核对结果/ })).toBe(todo);
  expect(todo.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("button", { name: "流式正文 1" })).toBeTruthy();
});

test("normalizes client tool answers and submits them through the shared Chat instance", () => {
  const addToolOutput = vi.fn();
  const addToolApprovalResponse = vi.fn();
  const pending = { current: false };
  render(
    <ConversationSessionView
      feedbackMode="cloud"
      title="会话"
      chat={{ addToolOutput, addToolApprovalResponse } as unknown as Chat<ChatUIMessage>}
      clientToolContinuation={{
        canContinue: () => true,
        pending,
        requestOptions: { body: { expected_revision: 3 } },
      }}
      conversationId="conversation"
      loading={false}
      branches={[]}
      scrollRef={createRef()}
      onStatusChange={vi.fn()}
      composer={() => <div>输入区</div>}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "回答客户端工具" }));

  expect(pending.current).toBe(true);
  expect(addToolOutput).toHaveBeenCalledWith({
    tool: "ask_user",
    toolCallId: "ask",
    output: {
      ok: true,
      status: "completed",
      data: { answers: { scope: { answers: ["云端"] } } },
    },
    options: { body: { expected_revision: 3 } },
  });

  pending.current = false;
  fireEvent.click(screen.getByRole("button", { name: "回答工具授权" }));
  expect(pending.current).toBe(true);
  expect(addToolApprovalResponse).toHaveBeenCalledWith({
    id: "approval",
    approved: true,
    options: { body: { expected_revision: 3 } },
  });
});
