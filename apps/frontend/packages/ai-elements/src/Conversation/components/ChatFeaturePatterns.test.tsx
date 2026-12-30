import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";
import { ChatActivePlan } from "./ChatActivePlan";
import { ChatCheckpoint } from "./ChatCheckpoint";
import { ChatCitedResponse } from "./ChatCitedResponse";
import { ChatComposerControls } from "./ChatComposerControls";
import { projectActiveTodoList } from "./ChatPlanState";
import { ChatRuntimeStatus } from "./ChatRuntimeStatus";
import { ChatToolPart } from "./ChatToolPart";
import { ExecutionPolicy } from "./ExecutionPolicy";

test("composer filters models and opens the reasoning levels in a second menu", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
  const selectModel = vi.fn();
  const selectReasoning = vi.fn();
  render(
    <ChatComposerControls
      models={[
        { id: "local", model: "comer" },
        { id: "next", model: "next-model" },
      ]}
      selectedModelId="local"
      onSelectModel={selectModel}
      reasoningEffort="xhigh"
      onReasoningEffortChange={selectReasoning}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "模型与推理强度" }));
  const search = await screen.findByPlaceholderText("搜索模型…");
  fireEvent.change(search, { target: { value: "next" } });
  expect(screen.queryByRole("option", { name: "comer" })).toBeNull();
  expect(screen.queryByRole("menuitemradio")).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: "next-model" }));
  expect(selectModel).toHaveBeenCalledWith("next");
  fireEvent.click(screen.getByRole("button", { name: /推理强度.*极高/ }));
  expect(await screen.findByRole("menuitemradio", { name: "极高", checked: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitemradio", { name: "高" }));
  expect(selectReasoning).toHaveBeenCalledWith("high");
  await waitFor(() => expect(screen.queryByRole("menuitemradio")).toBeNull());
  expect(screen.getByDisplayValue("next")).toBe(search);
});

test("reconnect attempts keep compaction and settings visible in one status until recovery", () => {
  const compaction = { state: "started", phase: "step" } as const;
  const retry = { state: "retrying", attempt: 2, maxAttempts: 5, reason: "timeout" } as const;
  const view = render(<ChatRuntimeStatus settingsPending contextCompaction={compaction} modelRetry={retry} />);
  const status = screen.getByRole("status");
  expect(status.textContent).toContain("正在重连");
  expect(status.textContent).toContain("2/5");
  expect(status.textContent).toContain("压缩上下文");
  expect(status.textContent).toContain("连接超时");
  expect(status.textContent).toContain("配置已更新");
  expect(screen.queryByRole("alert")).toBeNull();
  view.rerender(
    <ChatRuntimeStatus settingsPending contextCompaction={compaction} modelRetry={{ ...retry, attempt: 3 }} />,
  );
  expect(screen.getByRole("status")).toBe(status);
  expect(status.textContent).toContain("3/5");
  view.rerender(<ChatRuntimeStatus settingsPending contextCompaction={compaction} modelRetry={null} />);
  expect(status.textContent).toContain("正在压缩上下文");
  expect(status.textContent).not.toContain("重连");
  view.rerender(
    <ChatRuntimeStatus settingsPending={false} contextCompaction={null} modelRetry={{ ...retry, state: "failed" }} />,
  );
  expect(screen.getByRole("alert").textContent).toContain("重连失败");
  expect(screen.getByRole("alert").textContent).toContain("2/5");
  expect(screen.queryByRole("status")).toBeNull();
  view.rerender(<ChatRuntimeStatus settingsPending={false} contextCompaction={null} modelRetry={null} />);
  expect(view.container.childElementCount).toBe(0);
});

test("runtime status stacks pending settings and compaction outside the model menu", async () => {
  render(
    <>
      <ChatRuntimeStatus settingsPending contextCompaction={{ state: "started", phase: "step" }} />
      <ChatComposerControls
        models={[{ id: "local", model: "comer" }]}
        selectedModelId="local"
        onSelectModel={vi.fn()}
      />
    </>,
  );

  const status = screen.getByRole("status");
  expect(status.textContent).toContain("配置已更新，将在下次模型调用时生效");
  expect(status.textContent).toContain("正在压缩上下文");
  expect(status.textContent).toContain("完成后自动继续");
  expect(status.querySelectorAll("p")).toHaveLength(2);

  fireEvent.click(screen.getByRole("button", { name: "模型与推理强度" }));
  await screen.findByPlaceholderText("搜索模型…");
  expect(screen.getAllByText(/配置已更新/)).toHaveLength(1);
});

test("composer authorization control has visible hover and expanded feedback", () => {
  render(<ExecutionPolicy location="cloud" value="ask-for-approval" onChange={vi.fn()} />);
  const trigger = screen.getByRole("combobox", { name: "授权策略" });
  expect(trigger.classList.contains("bg-transparent")).toBe(true);
  expect(trigger.classList.contains("hover:bg-sidebar-accent/50")).toBe(true);
  expect(trigger.classList.contains("aria-expanded:bg-sidebar-accent/50")).toBe(true);
  expect(trigger.classList.contains("h-7")).toBe(true);
  expect(trigger.classList.contains("data-[size=sm]:rounded-full")).toBe(true);
});

test.each(["cloud", "local"] as const)("authorization descriptions match the %s environment", async (location) => {
  render(<ExecutionPolicy location={location} value="risk-based-approval" onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("combobox", { name: "授权策略" }));

  expect(await screen.findByRole("option", { name: /^请求批准/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /^帮我批准/ })).toBeTruthy();
  const full = screen.getByRole("option", { name: /^完全访问权限/ });
  expect(full.textContent).toContain(location === "cloud" ? "云端" : "这台电脑");
  expect(full.textContent).not.toContain(location === "cloud" ? "电脑" : "云端");
  expect(screen.getByRole("option", { name: /^帮我批准/ }).textContent).toContain("自动审核");
  expect(screen.queryByText(/应如何批准/)).toBeNull();
  expect(screen.queryByText("了解更多")).toBeNull();
});

async function chooseAuthorizationOption(name: RegExp) {
  fireEvent.click(screen.getByRole("combobox", { name: /授权策略/ }));
  const option = await screen.findByRole("option", { name });
  fireEvent.pointerDown(option);
  fireEvent.click(option);
}

test.each(["取消", "Escape", "开启完全访问"])("full access requires confirmation (%s)", async (action) => {
  const onChange = vi.fn();
  render(<ExecutionPolicy location="cloud" value="risk-based-approval" onChange={onChange} />);
  await chooseAuthorizationOption(/^完全访问权限/);
  expect(onChange).not.toHaveBeenCalled();
  const dialog = await screen.findByRole("alertdialog", { name: "允许助手完全访问云端环境？" });
  if (action === "Escape") {
    fireEvent.keyDown(dialog, { key: "Escape" });
  } else {
    fireEvent.click(screen.getByRole("button", { name: action }));
  }
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  if (action === "开启完全访问") {
    expect(onChange).toHaveBeenCalledExactlyOnceWith("full-access");
  } else {
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "授权策略" }).textContent).toContain("帮我批准");
  }
});

test("leaving full access applies the restricted policy immediately", async () => {
  const onChange = vi.fn();
  render(<ExecutionPolicy location="local" value="full-access" onChange={onChange} />);
  await chooseAuthorizationOption(/^请求批准/);
  expect(onChange).toHaveBeenCalledExactlyOnceWith("ask-for-approval");
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("invalid model-generated tool input does not expose internal validation diagnostics", () => {
  const diagnostic =
    'Invalid input for tool generate_images: AI_TypeValidationError: Type validation failed: expected array at ["prompts"]';
  render(
    <ChatToolPart
      part={{
        type: "dynamic-tool",
        toolName: "generate_images",
        toolCallId: "invalid-image-call",
        state: "output-error",
        input: { prompt: "sunset" },
        errorText: diagnostic,
        toolMetadata: { agent: { uiKind: "artifact" } },
      }}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: /generate_images\s*失败/ }));
  expect(screen.getByText("工具参数不符合约定，已阻止执行；模型会收到校验结果并可重新提交。")).toBeTruthy();
  expect(screen.queryByText(diagnostic)).toBeNull();
});

const liveAskUserPart = {
  type: "tool-ask_user" as const,
  toolCallId: "ask-live",
  state: "input-available" as const,
  input: {
    questions: [
      {
        id: "scope",
        header: "部署",
        question: "选择环境",
        options: [{ label: "云端", description: "托管" }],
      },
    ],
  },
  toolMetadata: { agent: { execution: "client", uiKind: "ask-user" } },
};

test("live ask_user renders a questionnaire-shaped skeleton until its response binding hydrates", () => {
  render(<ChatToolPart part={liveAskUserPart} />);

  expect(screen.getByRole("status", { name: "正在加载问题" })).toBeTruthy();
  expect(screen.queryByText("当前客户端缺少此问题的有效响应绑定。")).toBeNull();
  expect(screen.queryByRole("button", { name: "提交" })).toBeNull();
});

test.each(["submitting", "accepted"] as const)(
  "ask_user hides the questionnaire immediately while a response is %s",
  (state) => {
    render(<ChatToolPart part={liveAskUserPart} interactionResponseState={state} />);

    expect(screen.queryByRole("status", { name: "正在加载问题" })).toBeNull();
    expect(screen.queryByRole("button", { name: "提交" })).toBeNull();
  },
);

test("ask_user keeps the fail-closed message for a hydrated binding that cannot submit", () => {
  render(
    <ChatToolPart
      part={liveAskUserPart}
      interactionBindings={[
        {
          sourceSessionId: "session",
          assistantMessageId: "message",
          toolCallId: "ask-live",
          interactionId: "interaction",
          subjectRevision: 1,
          idempotencyKey: "response",
          status: "open",
          request: { kind: "question", prompt: "Continue?" },
        },
      ]}
      interactionController={{
        bindings: [],
        bindingsFor: () => [],
        responseStateFor: () => "idle",
        canSubmit: () => false,
        submit: vi.fn(async () => false),
      }}
    />,
  );

  expect(screen.getByText("当前客户端缺少此问题的有效响应绑定。")).toBeTruthy();
  expect(screen.queryByRole("status", { name: "正在加载问题" })).toBeNull();
});

for (const [text, startIndex, endIndex] of [
  ["First.\n\nSecond paragraph.", 0, 5],
  ["First paragraph.\n\nSecond.", 18, 24],
] as const) {
  test(`native citations use full-message offsets across Markdown blocks: ${startIndex}`, () => {
    render(
      <ChatCitedResponse
        text={text}
        streaming={false}
        sources={[]}
        citations={[
          {
            source: {
              type: "source",
              sourceType: "url",
              id: "evidence",
              url: "https://example.com/evidence",
              title: "Evidence",
            },
            startIndex,
            endIndex,
          },
        ]}
      />,
    );
    expect(screen.queryAllByRole("link", { name: "引用：Evidence" })).toHaveLength(1);
  });
}

test("citations match explicit source URLs without inventing references", () => {
  render(
    <ChatCitedResponse
      streaming={false}
      text="根据[文档](https://example.com/doc)，也可读[其他](https://example.com/other)。"
      sources={[{ type: "source-url", sourceId: "doc", url: "https://example.com/doc", title: "官方文档" }]}
    />,
  );
  expect(screen.getByRole("link", { name: /文档/ }).getAttribute("href")).toBe("https://example.com/doc");
  expect(screen.getByRole("link", { name: "其他" }).getAttribute("href")).toBe("https://example.com/other");
  expect(screen.queryByText("2")).toBeNull();
});

test("local Markdown links keep their label and expose their full workspace path", async () => {
  const openWorkspaceFile = vi.fn();
  const { container } = render(
    <ChatCitedResponse
      streaming={false}
      text="已完成 [本地报告](./reports/local%20report.md)，参考 [外部说明](https://example.com/help)。"
      sources={[]}
      onOpenWorkspaceFile={openWorkspaceFile}
      workspaceRoot="/workspace"
    />,
  );

  const link = screen.getByRole("button", { name: "打开文件 本地报告" });
  expect(link.querySelector(".lucide-book-open-text")).toBeTruthy();
  expect(link.classList.contains("text-link")).toBe(true);
  expect(container.querySelector("a button")).toBeNull();
  fireEvent.focus(link);
  await waitFor(() => {
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain(
      "/workspace/reports/local report.md",
    );
  });
  fireEvent.click(link);
  expect(openWorkspaceFile).toHaveBeenCalledWith("reports/local report.md");
  expect(screen.getByRole("link", { name: "外部说明" }).getAttribute("href")).toBe("https://example.com/help");
});

test.each([
  ["/workspace/src/tables.ts:89", "/workspace/src/tables.ts"],
  ["./src/tables.ts:89:3", "src/tables.ts"],
  ["/workspace/src/tables.ts", "/workspace/src/tables.ts"],
])("opens the file referenced by %s", (href, path) => {
  const openWorkspaceFile = vi.fn();
  render(
    <ChatCitedResponse
      streaming={false}
      text={`[定义](${href})`}
      sources={[]}
      workspaceRoot="/workspace"
      onOpenWorkspaceFile={openWorkspaceFile}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "打开文件 定义" }));
  expect(openWorkspaceFile).toHaveBeenCalledExactlyOnceWith(path);
});

test("unresolved workspace paths cannot navigate to a nonexistent web route", () => {
  render(<ChatCitedResponse streaming={false} text="[本地报告](./reports/local.md)" sources={[]} />);
  expect(screen.getByText("本地报告")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});
test("native citations do not duplicate explicit URL fallback citations", () => {
  const url = "https://example.com/evidence";
  render(
    <ChatCitedResponse
      streaming={false}
      text={`[Evidence](${url})`}
      sources={[{ type: "source-url", sourceId: "evidence", url, title: "Evidence" }]}
      citations={[
        {
          source: { type: "source", sourceType: "url", id: "evidence", url, title: "Evidence" },
          startIndex: 1,
          endIndex: 9,
        },
      ]}
    />,
  );
  expect(screen.getAllByRole("link", { name: "引用：Evidence" })).toHaveLength(1);
  expect(screen.getByRole("link", { name: "Evidence" }).getAttribute("href")).toBe(url);
});

test("positioned and unpositioned native citations keep one global numbering sequence", () => {
  render(
    <ChatCitedResponse
      streaming={false}
      text="证据"
      sources={[]}
      citations={[
        {
          source: {
            type: "source",
            sourceType: "url",
            id: "positioned",
            url: "https://example.com/positioned",
            title: "Positioned",
          },
          startIndex: 0,
          endIndex: 2,
        },
        {
          source: {
            type: "source",
            sourceType: "url",
            id: "unpositioned",
            url: "https://example.com/unpositioned",
            title: "Unpositioned",
          },
        },
      ]}
    />,
  );
  expect(screen.getByRole("link", { name: "引用：Positioned" }).textContent).toMatch(/^1/);
  expect(screen.getByRole("link", { name: "引用：Unpositioned" }).textContent).toMatch(/^2/);
});
test("native citations render without a separate source part and preserve emoji and Markdown", () => {
  const text = "😀 **结论** 与 [指南](https://example.com/guide)";
  render(
    <ChatCitedResponse
      streaming={false}
      text={text}
      sources={[]}
      citations={[
        {
          source: {
            type: "source",
            sourceType: "url",
            id: "evidence",
            url: "https://example.com/evidence?query=ui#result",
            title: "Evidence",
          },
          startIndex: 0,
          endIndex: 2,
          citedText: "😀",
        },
        {
          source: {
            type: "source",
            sourceType: "url",
            id: "evidence",
            url: "https://example.com/evidence?query=ui#result",
            title: "Evidence",
          },
          startIndex: 3,
          endIndex: 9,
          citedText: "结论",
        },
      ]}
    />,
  );

  expect(document.body.textContent).toContain("😀");
  expect(screen.getByText("结论").getAttribute("data-streamdown")).toBe("strong");
  expect(screen.getByRole("link", { name: "指南" }).getAttribute("href")).toBe("https://example.com/guide");
  const citations = screen.getAllByRole("link", { name: "引用：Evidence" });
  expect(citations).toHaveLength(2);
  expect(citations[0].getAttribute("href")).toBe("https://example.com/evidence?query=ui#result");
});
test("document citations use the application resolver and unpositioned evidence remains visible", () => {
  render(
    <ChatCitedResponse
      streaming={false}
      text="结论"
      sources={[]}
      resolveSourceHref={(source) => {
        const value = source as Record<string, unknown>;
        return value.sourceId === "document" ? "/api/chat-server/conversations/c/sources/document/content" : undefined;
      }}
      citations={[
        {
          source: {
            type: "source",
            sourceType: "document",
            id: "document",
            mediaType: "application/pdf",
            title: "内部文档",
            filename: "internal.pdf",
          },
          citedText: "证据原文",
        },
      ]}
    />,
  );
  expect(screen.getByRole("link", { name: "引用：内部文档" }).getAttribute("href")).toBe(
    "/api/chat-server/conversations/c/sources/document/content",
  );
});
const publishedReport = {
  file_id: "a".repeat(32),
  filename: "report.md",
  title: "报告",
  media_type: "text/markdown",
  workspace_path: "/workspace/report.md",
  etag: `"${"a".repeat(32)}"`,
  updated: false,
};

const publicationError = { code: "failed", message: "missing file", retryable: false };
test.each([
  ["published", { ok: true, status: "completed", data: { files: [publishedReport] } }, "completed"],
  ["progress", { ok: true, status: "running", progress: { done: 1, total: 2 } }, "running"],
  ["failure", { ok: false, status: "failed", error: publicationError }, "failed"],
  ["partial", { ok: false, status: "partial", data: { files: [publishedReport] }, error: publicationError }, "failed"],
  ["missing batch", { ok: true, status: "completed", data: publishedReport }, "failed"],
  ["empty batch", { ok: true, status: "completed", data: { files: [] } }, "failed"],
  ["invalid result", null, "failed"],
] as const)(
  "sandbox publication %s settles the associated artifact todo from real outcomes",
  (_case, output, expected) => {
    const todo = {
      type: "tool-update_plan",
      toolCallId: "todo",
      toolMetadata: { agent: { uiKind: "todo-list" } },
      state: "output-available",
      input: {},
      output: {
        ok: true,
        status: "completed",
        data: { plan: [{ step: "保存报告", status: "in_progress", deliverable: "artifact" }] },
      },
    } as const;
    const parts: ChatUIMessage["parts"] = [
      todo,
      {
        type: "tool-upload_artifacts",
        toolCallId: "save",
        state: "output-available",
        input: {},
        toolMetadata: { agent: { uiKind: "artifact" } },
        output,
      },
    ];
    expect(projectActiveTodoList([{ id: "reply", role: "assistant", parts }])?.todos[0]?.status).toBe(expected);
    expect(
      projectActiveTodoList([{ id: "reply", role: "assistant", parts: [...parts, { ...todo, toolCallId: "next" }] }])
        ?.todos[0]?.status,
    ).toBe("running");
  },
);
test.each(["write_file", "apply_patch", "browser__screenshot", "desktop__screenshot"])(
  "%s does not consume a planned upload",
  (name) => {
    const parts: ChatUIMessage["parts"] = [
      {
        type: "tool-update_plan",
        toolCallId: "plan",
        toolMetadata: { agent: { uiKind: "todo-list" } },
        state: "output-available",
        input: {},
        output: {
          ok: true,
          status: "completed",
          data: { plan: [{ step: "发布报告", status: "pending", deliverable: "artifact" }] },
        },
      },
      {
        type: `tool-${name}`,
        toolCallId: "evidence",
        toolMetadata: { agent: { uiKind: "artifact" } },
        state: "output-available",
        input: {},
        output: { ok: true, status: "completed", data: { files: [publishedReport] } },
      },
    ];
    expect(projectActiveTodoList([{ id: "reply", role: "assistant", parts }])?.todos[0]?.status).toBe("pending");
  },
);

test("a preliminary tool output cannot replace the plan or complete a deliverable", () => {
  const plan = {
    type: "tool-update_plan",
    toolCallId: "plan",
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-available",
    input: {},
    output: {
      ok: true,
      status: "completed",
      data: { plan: [{ step: "保存报告", status: "in_progress", deliverable: "artifact" }] },
    },
  } as const;
  const parts: ChatUIMessage["parts"] = [
    plan,
    {
      type: "tool-upload_artifacts",
      toolCallId: "save",
      state: "output-available",
      preliminary: true,
      toolMetadata: { agent: { uiKind: "artifact" } },
      input: {},
      output: { ok: true, status: "completed", data: { files: [publishedReport] } },
    },
    { ...plan, toolCallId: "next", preliminary: true, output: { ok: true, status: "completed", data: { plan: [] } } },
  ];
  const active = projectActiveTodoList([{ id: "reply", role: "assistant", parts }]);
  expect(active?.todos.map((item) => item.content)).toEqual(["保存报告"]);
  expect(active?.todos[0]?.status).toBe("running");
});

test("a failed plan update keeps the latest successful snapshot", () => {
  const successful: ChatUIMessage["parts"][number] = {
    type: "tool-update_plan",
    toolCallId: "current",
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-available",
    input: {},
    output: { ok: true, status: "completed", data: { plan: [{ step: "继续实现", status: "in_progress" }] } },
  };
  const failed: ChatUIMessage["parts"][number] = {
    type: "tool-update_plan",
    toolCallId: "failed",
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-error",
    input: {},
    errorText: "更新失败",
  };
  const projected = projectActiveTodoList([{ id: "reply", role: "assistant", parts: [successful, failed] }]);
  expect(projected?.todos.map((todo) => todo.content)).toEqual(["继续实现"]);
});
test("a newly admitted turn clears the previous turn plan before publishing its own", () => {
  const oldPlan: ChatUIMessage["parts"][number] = {
    type: "tool-update_plan",
    toolCallId: "old-plan",
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-available",
    input: {},
    output: { ok: true, status: "completed", data: { plan: [{ step: "旧任务", status: "completed" }] } },
  };
  const metadata = (runId: string) => ({
    runId,
    providerId: "provider",
    model: "model",
    responseId: null,
    parentResponseId: null,
    status: "streaming" as const,
    historyRevision: 1,
  });
  const waitingForAdmission: ChatUIMessage[] = [
    { id: "old-reply", role: "assistant", metadata: metadata("old-run"), parts: [oldPlan] },
    { id: "next-request", role: "user", parts: [{ type: "text", text: "新任务" }] },
  ];
  const failedNewPlan: ChatUIMessage["parts"][number] = {
    type: "tool-update_plan",
    toolCallId: "new-plan",
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-error",
    input: {},
    errorText: "更新失败",
  };

  expect(projectActiveTodoList(waitingForAdmission)?.todos.map((todo) => todo.content)).toEqual(["旧任务"]);
  expect(
    projectActiveTodoList([
      ...waitingForAdmission,
      { id: "new-reply", role: "assistant", metadata: metadata("new-run"), parts: [] },
    ]),
  ).toBeNull();
  expect(
    projectActiveTodoList([
      ...waitingForAdmission,
      { id: "new-reply", role: "assistant", metadata: metadata("new-run"), parts: [failedNewPlan] },
    ]),
  ).toBeNull();
});
test("a later turn cannot inherit an older plan and an empty snapshot clears the current turn", () => {
  const plan: ChatUIMessage["parts"][number] = {
    type: "tool-update_plan",
    toolCallId: "plan",
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-available",
    input: {},
    output: {
      ok: true,
      status: "completed",
      data: { plan: [{ step: "保存报告", status: "in_progress", deliverable: "artifact" }] },
    },
  };
  const unrelatedArtifact: ChatUIMessage["parts"][number] = {
    type: "tool-upload_artifacts",
    toolCallId: "later-file",
    toolMetadata: { agent: { uiKind: "artifact" } },
    state: "output-available",
    input: {},
    output: { ok: true, status: "completed", data: { files: [publishedReport] } },
  };
  const messages: ChatUIMessage[] = [
    { id: "plan-owner", role: "assistant", parts: [plan] },
    { id: "later-turn", role: "assistant", parts: [unrelatedArtifact] },
  ];
  expect(projectActiveTodoList(messages)).toBeNull();

  const clearPlan: ChatUIMessage["parts"][number] = {
    ...plan,
    toolCallId: "clear",
    output: { ok: true, status: "completed", data: { plan: [] } },
  };
  expect(projectActiveTodoList([{ id: "current-turn", role: "assistant", parts: [plan, clearPlan] }])).toBeNull();
});
test("checkpoint prevents duplicate requests and preserves retry after failure", async () => {
  let reject: (error: Error) => void = () => {};
  const fork = vi.fn(
    () =>
      new Promise<void>((_resolve, rejectPromise) => {
        reject = rejectPromise;
      }),
  );
  render(<ChatCheckpoint messageId="reply" disabled={false} onFork={fork} />);
  const button = screen.getByRole("button", { name: "从此处创建分支" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(fork).toHaveBeenCalledTimes(1);
  reject(new Error("网络不可用"));
  await screen.findByRole("alert");
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  expect(screen.getByRole("alert").textContent).toContain("网络不可用");
});

test("a cancelled Turn retains committed batches and stops every unfinished step on replay", () => {
  const plan = {
    type: "tool-update_plan",
    toolCallId: "plan",
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-available",
    input: {},
    output: {
      ok: true,
      status: "completed",
      data: {
        plan: [
          { step: "旧报告", status: "completed", deliverable: "artifact" },
          { step: "新报告", status: "in_progress", deliverable: "artifact" },
          { step: "首批图片", status: "pending", deliverable: "image" },
          { step: "第二批图片", status: "pending", deliverable: "image" },
          { step: "视频", status: "pending", deliverable: "video" },
          { step: "核实数据", status: "pending" },
        ],
      },
    },
  } as const;
  const upload = {
    type: "tool-upload_artifacts",
    toolCallId: "upload",
    toolMetadata: { agent: { uiKind: "artifact" } },
    state: "output-available",
    input: {},
    output: { ok: true, status: "completed", data: { files: [publishedReport] } },
  } as const;
  const parts: ChatUIMessage["parts"] = [
    plan,
    upload,
    { ...upload, type: "tool-generate_images", toolCallId: "other", toolMetadata: {} },
    { ...upload, type: "tool-generate_images", toolCallId: "first" },
    {
      ...upload,
      type: "tool-generate_images",
      toolCallId: "second",
      output: { ok: false, status: "partial", data: { files: [publishedReport] }, error: publicationError },
    },
    {
      type: "tool-generate_video",
      toolCallId: "video",
      input: {},
      state: "output-denied",
      approval: { id: "denied", approved: false },
      toolMetadata: upload.toolMetadata,
    },
  ];
  const message = { id: "reply", role: "assistant" as const, parts };
  const active = projectActiveTodoList([message]);
  expect(active).toBeTruthy();
  const view = render(<ChatActivePlan plan={active!} />);
  expect(screen.getByRole("button", { name: /3\/6 已完成 · 1 已取消 · 1 失败/ })).toBeTruthy();
  const cancelled = projectActiveTodoList([{ ...message, metadata: { status: "cancelled" } }]);
  view.rerender(<ChatActivePlan plan={cancelled!} />);
  expect(screen.getByRole("button", { name: /3\/6 已完成 · 2 已取消 · 1 失败/ })).toBeTruthy();
  expect(plan.output.data.plan[1].status).toBe("in_progress");
});

test("a persisted cancelled step is terminal and an invalid update cannot erase the preceding plan", () => {
  const snapshot = (status: string) =>
    ({
      type: "tool-update_plan",
      toolCallId: status,
      toolMetadata: { agent: { uiKind: "todo-list" } },
      state: "output-available",
      input: {},
      output: { ok: true, status: "completed", data: { plan: [{ step: "报告", status, deliverable: "artifact" }] } },
    }) as const;
  const active = projectActiveTodoList([
    {
      id: "replay",
      role: "assistant",
      parts: [snapshot("cancelled"), snapshot("invalid")],
    },
  ]);
  expect(active?.todos[0]?.status).toBe("cancelled");
});
