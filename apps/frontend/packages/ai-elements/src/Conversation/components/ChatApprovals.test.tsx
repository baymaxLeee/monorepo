import { authFetch } from "@repo/api";
import type * as Api from "@repo/api";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import {
  useInteractionResponseController,
  type InteractionPresentationBinding,
  type SubmitInteractionResponse,
} from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "../lib/chat-message";
import type { DelegatedTaskStreamFrame } from "../lib/delegated-task-stream";
import { ConversationHostContext, type ConversationHost } from "../lib/session-host";
import { AgentTreeProvider, AgentTreeObserver } from "./AgentTreeView";
import { ChatPrompt } from "./ChatPrompt";

let publish: (frame: DelegatedTaskStreamFrame) => void;
vi.mock("@repo/api", async (importOriginal) => ({
  ...(await importOriginal<typeof Api>()),
  authFetch: vi.fn(
    async (_url, { signal }: { signal: AbortSignal }) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            publish = (frame) => {
              const second = frame.childSessionId === "child-two";
              const event = { taskId: second ? "task-two" : "task", name: second ? "检查员二" : "检查员", frame };
              stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
            };
            signal.addEventListener("abort", () => stream.close(), { once: true });
          },
        }),
      ),
  ),
}));

type LocalBridge = Extract<ConversationHost, { kind: "local" }>["bridge"];
function localBridge(): LocalBridge {
  return {
    openDelegatedTaskStream: vi.fn(async () => ({
      subscriptionId: "sub",
      frame: { childSessionId: "child", cursor: 0, status: "working" as const, messages: [], interactionBindings: [] },
    })),
    closeDelegatedTaskStream: vi.fn(async () => {}),
    subscribe: (receive) => {
      publish = (frame) =>
        receive({
          type: "delegated-task-stream",
          subscriptionId: "sub",
          frame: frame as Awaited<ReturnType<LocalBridge["openDelegatedTaskStream"]>>["frame"],
        });
      return () => {};
    },
  };
}
vi.mock("@repo/ai-elements/prompt-input", () => ({
  PromptInput: ({ headerRender }: { headerRender?: () => React.ReactNode }) => (
    <form aria-label="消息输入">
      {headerRender?.()}
      <textarea aria-label="消息" />
    </form>
  ),
}));

const binding = (sourceSessionId: string): InteractionPresentationBinding => ({
  sourceSessionId,
  assistantMessageId: "turn",
  toolCallId: "call",
  interactionId: "approval",
  subjectRevision: 1,
  idempotencyKey: "answer",
  status: "open",
  request: { kind: "approval", prompt: "允许打开计算器吗？" },
  approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline", sessionOptionId: "approve-for-session" },
});
const messages: ChatUIMessage[] = [
  {
    id: "turn",
    role: "assistant",
    parts: [
      {
        type: "tool-bash",
        toolCallId: "call",
        state: "approval-requested",
        input: { command: "open -a Calculator" },
        approval: { id: "approval" },
      },
      {
        type: "tool-spawn_agent",
        toolCallId: "spawn",
        state: "output-available",
        input: { task_name: "检查员" },
        output: { taskId: "task" },
      },
    ],
  },
];
function Conversation({
  bindings,
  submit,
  transcript = messages,
  bridge,
}: {
  bindings: InteractionPresentationBinding[];
  submit: SubmitInteractionResponse;
  transcript?: ChatUIMessage[];
  bridge?: LocalBridge;
}) {
  const controller = useInteractionResponseController({
    conversationId: "root",
    bindings,
    submitInteractionResponse: submit,
  });
  return (
    <ConversationHostContext.Provider
      value={
        bridge
          ? { kind: "local", bridge, submitInteractionResponse: submit }
          : { kind: "cloud", submitInteractionResponse: submit }
      }
    >
      <AgentTreeProvider conversationId="root" rootMessages={transcript} rootController={controller}>
        <AgentTreeObserver messages={transcript} />
        <main aria-label="消息记录" />
        <ChatPrompt
          activePlan={{
            toolCallId: "plan",
            todos: [{ id: "check", content: "核对结果", status: "in_progress" }],
            deliverableCompletion: { artifact: [], image: [], video: [] },
          }}
        />
      </AgentTreeProvider>
    </ConversationHostContext.Provider>
  );
}

test("root and child approvals replace composer todos until each exact source request is answered", async () => {
  const submit = vi.fn<SubmitInteractionResponse>(async () => {});
  render(<Conversation bindings={[binding("root")]} submit={submit} />);
  await act(async () =>
    publish({
      childSessionId: "child",
      cursor: 1,
      status: "working",
      messages: [{ ...messages[0]!, parts: [messages[0]!.parts[0]!] }],
      interactionBindings: [binding("child")],
    }),
  );
  const composer = screen.getByRole("form", { name: "消息输入" });
  const approvals = screen.getByRole("region", { name: "会话审批" });
  expect(composer.previousElementSibling).toBe(approvals);
  expect(screen.queryByLabelText("任务进度")).toBeNull();
  expect(within(screen.getByRole("main")).queryByRole("region", { name: "会话审批" })).toBeNull();
  expect(within(approvals).getByText("主 Agent")).toBeTruthy();
  expect(within(approvals).queryByText("检查员")).toBeNull();
  expect(within(approvals).getByText("另有 1 项待审批")).toBeTruthy();
  fireEvent.click(within(approvals).getByRole("button", { name: "更多批准选项" }));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "允许本会话" })));
  expect(submit.mock.calls[0]?.[0]).toMatchObject({ sourceSessionId: "root", interactionId: "approval" });
  expect(within(approvals).getByText("检查员")).toBeTruthy();
  await act(async () => fireEvent.click(within(approvals).getByRole("button", { name: "拒绝" })));
  expect(submit.mock.calls[1]?.[0]).toMatchObject({
    sourceSessionId: "child",
    interactionId: "approval",
    value: { optionId: "decline" },
  });
  expect(screen.queryByRole("region", { name: "会话审批" })).toBeNull();
  expect(within(composer).getByLabelText("任务进度")).toBeTruthy();
});

test("a new root request never replaces the child being reviewed, and withdrawn requests leave the queue", async () => {
  const submit = vi.fn<SubmitInteractionResponse>(async () => {});
  const view = render(<Conversation bindings={[]} submit={submit} />);
  await act(async () =>
    publish({
      childSessionId: "child",
      cursor: 1,
      status: "working",
      messages: [{ ...messages[0]!, parts: [messages[0]!.parts[0]!] }],
      interactionBindings: [binding("child")],
    }),
  );
  const rootRequest = (id: string): InteractionPresentationBinding => ({
    ...binding("root"),
    interactionId: id,
    request: { kind: "approval", prompt: id },
  });
  const older = rootRequest("older");
  const withdrawn = rootRequest("withdrawn");
  const latest = rootRequest("latest");
  view.rerender(<Conversation bindings={[older, withdrawn]} submit={submit} />);
  view.rerender(<Conversation bindings={[older, latest]} submit={submit} />);
  expect(screen.getByText("另有 2 项待审批")).toBeTruthy();
  expect(screen.queryByText("latest")).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "拒绝" })));
  expect(submit.mock.calls[0]?.[0].sourceSessionId).toBe("child");
  expect(screen.getByText("latest")).toBeTruthy();
  view.rerender(<Conversation bindings={[older]} submit={submit} />);
  expect(screen.getByText("older")).toBeTruthy();
  expect(screen.queryByText("另有 1 项待审批")).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
});

test("a failed answer keeps the approval visible and a refreshed settlement restores todos", async () => {
  const submit = vi.fn<SubmitInteractionResponse>(async () => {
    throw new Error("连接中断，请重试");
  });
  const view = render(<Conversation bindings={[binding("root")]} submit={submit} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "拒绝" })));
  expect(screen.getByRole("alert").textContent).toBe("连接中断，请重试");
  expect(screen.queryByLabelText("任务进度")).toBeNull();
  expect(screen.getByRole("button", { name: "拒绝" }).hasAttribute("disabled")).toBe(false);
  view.unmount();
  render(<Conversation bindings={[{ ...binding("root"), status: "settled" }]} submit={submit} />);
  expect(screen.queryByRole("region", { name: "会话审批" })).toBeNull();
  expect(screen.getByLabelText("任务进度")).toBeTruthy();
});

test.each([
  ["cloud", "root"],
  ["cloud", "child"],
  ["local", "root"],
  ["local", "child"],
])("%s %s uses the shared card for command approval then network access", async (host, source) => {
  const bridge = host === "local" ? localBridge() : undefined;
  const command = "curl -sS https://example.com";
  const transcript: ChatUIMessage[] = [
    {
      id: "turn",
      role: "assistant",
      parts: [{ type: "tool-bash", toolCallId: "call", state: "input-available", input: { command } }],
    },
  ];
  const submit = vi.fn<SubmitInteractionResponse>(async () => {});
  const exec = { ...binding(source), request: { kind: "approval", prompt: "执行此命令吗？" } } as const;
  const network = {
    ...exec,
    interactionId: "network",
    idempotencyKey: "network-answer",
    request: { kind: "network-approval", prompt: "允许这条命令连接 https://example.com:443 吗？" },
  } as const;
  const root = source === "root";
  const renderRoot = (requests: InteractionPresentationBinding[]) => (
    <Conversation
      bridge={bridge}
      bindings={root ? requests : []}
      submit={submit}
      transcript={root ? transcript : messages}
    />
  );
  const view = render(renderRoot([exec]));
  const sendFrame = (cursor: number, interactionBindings: InteractionPresentationBinding[]) =>
    act(async () =>
      publish({ childSessionId: source, cursor, status: "working", messages: transcript, interactionBindings }),
    );
  if (!root) await sendFrame(1, [exec]);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "允许一次" })));
  if (root) view.rerender(renderRoot([network]));
  else await sendFrame(2, [network]);
  const card = within(screen.getByRole("group", { name: `${root ? "主 Agent" : "检查员"} 网络访问审批` }));
  expect(card.getByText(network.request.prompt)).toBeTruthy();
  expect(card.queryByText("终端")).toBeNull();
  expect(card.queryByRole("button", { name: "本会话允许此地址" })).toBeNull();
  fireEvent.click(card.getByRole("button", { name: "更多批准选项" }));
  expect(screen.getByRole("menuitem", { name: "本会话允许此地址" }).getAttribute("aria-description")).toContain(
    root ? "主 Agent" : "检查员",
  );
  if (root) {
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(submit).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(card.getByRole("button", { name: "允许连接一次" })));
  } else {
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "本会话允许此地址" })));
    if (bridge) expect(bridge.openDelegatedTaskStream).toHaveBeenCalledWith("root", "task", undefined);
  }
  expect(
    submit.mock.calls.map(([response]) => [response.sourceSessionId, response.interactionId, response.value.optionId]),
  ).toEqual([
    [source, "approval", "accept"],
    [source, "network", root ? "accept" : "approve-for-session"],
  ]);
});

test("rule approval displays the server's exact prefix and remains distinct from session approval", async () => {
  const submit = vi.fn<SubmitInteractionResponse>(async () => {});
  const request = binding("root");
  render(
    <Conversation
      submit={submit}
      bindings={[
        {
          ...request,
          approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline" },
          request: {
            ...request.request,
            proposedExecPolicyAmendment: { command: ["open", "-a", "Calculator"] },
            options: [{ id: "approve-execpolicy-amendment", label: "允许类似命令" }],
          },
        },
      ]}
    />,
  );
  expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "更多批准选项" }));
  expect(screen.getByRole("menu").hasAttribute("data-agent-hidden")).toBe(true);
  expect(screen.getAllByRole("menuitem")).toHaveLength(2);
  const rule = await screen.findByRole("menuitem", { name: "允许类似命令" });
  fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
  act(() => rule.focus());
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain("open -a Calculator"),
  );
  expect(submit).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(rule));
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    sourceSessionId: "root",
    interactionId: "approval",
    subjectRevision: 1,
    idempotencyKey: "answer",
    value: { optionId: "approve-execpolicy-amendment" },
  });
});

test.each([
  ["Enter", "accept"],
  ["Escape", "decline"],
])("command approval handles %s only from its own card", async (key, optionId) => {
  const submit = vi.fn<SubmitInteractionResponse>(async () => {});
  const source = binding("root");
  render(
    <Conversation
      bindings={[
        {
          ...source,
          approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline" },
          request: {
            ...source.request,
            proposedExecPolicyAmendment: { command: ["open", "-a", "Calculator"] },
            options: [{ id: "approve-execpolicy-amendment", label: "允许类似命令" }],
          },
        },
      ]}
      submit={submit}
    />,
  );
  fireEvent.keyDown(screen.getByRole("textbox", { name: "消息" }), { key });
  expect(submit).not.toHaveBeenCalled();
  const card = screen.getByRole("group", { name: "主 Agent 命令审批" });
  await act(async () => fireEvent.keyDown(card, { key }));
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sourceSessionId: "root", value: { optionId } }),
  );
});

test("cloud observes two delegated approvals over one connection and submits each to its source", async () => {
  vi.mocked(authFetch).mockClear();
  const submit = vi.fn<SubmitInteractionResponse>(async () => {});
  const spawn = messages[0]!.parts[1]!;
  if (spawn.type !== "tool-spawn_agent" || spawn.state !== "output-available") throw new Error("missing spawn fixture");
  render(
    <Conversation
      bindings={[]}
      submit={submit}
      transcript={[
        {
          ...messages[0]!,
          parts: [
            spawn,
            { ...spawn, toolCallId: "spawn-two", input: { task_name: "检查员二" }, output: { taskId: "task-two" } },
          ],
        },
      ]}
    />,
  );
  expect(authFetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    publish({
      childSessionId: "child",
      cursor: 1,
      status: "working",
      messages: [],
      interactionBindings: [binding("child")],
    });
    publish({
      childSessionId: "child-two",
      cursor: 1,
      status: "working",
      messages: [],
      interactionBindings: [binding("child-two")],
    });
  });
  expect(screen.getByText("另有 1 项待审批")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "拒绝" })));
  expect(screen.getByText("检查员二")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "允许一次" })));
  expect(submit.mock.calls.map(([response]) => [response.sourceSessionId, response.value.optionId])).toEqual([
    ["child", "decline"],
    ["child-two", "accept"],
  ]);
  expect(screen.queryByRole("region", { name: "会话审批" })).toBeNull();
});
