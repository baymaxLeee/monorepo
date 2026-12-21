import * as chatApi from "@repo/api/chat";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { DynamicToolUIPart } from "ai";
import { expect, test, vi } from "vitest";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
} from "../hooks/useInteractionResponseController";
import { useChatStore } from "../store/useChatStore";
import { renderConversation as render } from "../test/render";
import { ChatImagePreview } from "./ChatImagePreview";
import { ChatMessageView, type ChatMessageViewProps } from "./ChatMessageView";
import { SessionApproval } from "./SessionApproval";

vi.stubGlobal(
  "IntersectionObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const submitInteraction = vi.fn(async () => true);
const bindingFor = (assistantMessageId: string, toolCallId: string): InteractionPresentationBinding => ({
  sourceSessionId: "session",
  assistantMessageId,
  toolCallId,
  interactionId: `interaction-${toolCallId}`,
  subjectRevision: 1,
  idempotencyKey: `response-${toolCallId}`,
  status: "open",
  request: { kind: "approval", prompt: "Allow?" },
  approvalOptions: { acceptOptionId: "allow", declineOptionId: "deny", sessionOptionId: "allow-session" },
});
const interactionController: InteractionResponseController = {
  bindings: [],
  bindingsFor: (assistantMessageId, toolCallId) => [bindingFor(assistantMessageId, toolCallId)],
  responseStateFor: () => "idle",
  canSubmit: () => true,
  submit: submitInteraction,
};

const props: Omit<ChatMessageViewProps, "message"> = {
  conversationId: "conversation",
  streaming: true,
  onOpenArtifact: vi.fn(),
  onOpenFile: vi.fn(),
  onOpenWorkspaceFile: vi.fn(),
  interactionController,
  busy: false,
};

function message(part: DynamicToolUIPart) {
  return <ChatMessageView {...props} message={{ id: "message", role: "assistant", parts: [part] }} />;
}

const running: DynamicToolUIPart = {
  type: "dynamic-tool",
  toolName: "fetch",
  toolCallId: "tool",
  state: "input-available",
  input: { query: "raw-input" },
};

test("local assistant Markdown links open workspace previews", () => {
  const onOpenWorkspaceFile = vi.fn();
  render(
    <ChatMessageView
      {...props}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      message={{
        id: "message",
        role: "assistant",
        parts: [{ type: "text", text: "[查看报告](./reports/demo.md)" }],
      }}
    />,
  );

  const link = screen.getByRole("button", { name: "打开文件 查看报告" });
  expect(link.querySelector(".lucide-book-open-text")).toBeTruthy();
  fireEvent.click(link);
  expect(onOpenWorkspaceFile).toHaveBeenCalledWith("reports/demo.md");
});

test("user supplements keep attachment tags separate from the assistant's file links and gallery", () => {
  const input = {
    type: "file" as const,
    filename: "input.png",
    mediaType: "image/png",
    url: "data:image/png;base64,YQ==",
  };
  const output = { ...input, filename: "output.png", url: "data:image/png;base64,Yg==" };
  render(
    <ChatMessageView
      {...props}
      message={{
        id: "reply",
        role: "assistant",
        parts: [{ type: "steering-message", id: "follow-up", parts: [input] }, output],
      }}
    />,
  );
  const tag = screen.getByRole("button", { name: "打开文件 input.png" });
  expect(tag.querySelector("img")?.getAttribute("src")).toBe(input.url);
  fireEvent.click(tag);
  expect(useChatStore.getState().imagePreview.images).toMatchObject([{ inlineUrl: input.url }]);
  const link = screen.getByRole("button", { name: "打开文件 output.png" });
  expect(link.classList.contains("text-link")).toBe(true);
  expect(link.querySelector("img")).toBeNull();
  expect(link.querySelector(".lucide-file-image")?.getAttribute("aria-hidden")).toBe("true");
  fireEvent.click(link);
  expect(useChatStore.getState().imagePreview.images).toMatchObject([{ inlineUrl: output.url }]);
  useChatStore.getState().closeImagePreview();
});

test("assistant files use typed download links and never open arbitrary paths from native parts", () => {
  const csv = {
    type: "file" as const,
    filename: "results.csv",
    mediaType: "text/csv",
    url: "data:text/csv;base64,YQ==",
  };
  const image = {
    type: "file" as const,
    filename: "plot.png",
    mediaType: "image/png",
    url: "data:image/png;base64,Yw==",
  };
  render(
    <ChatMessageView
      {...props}
      message={{
        id: "reply",
        role: "assistant",
        parts: [csv, { ...image, filename: "private.png", url: "file:///private/private.png" }, image],
      }}
    />,
  );
  const download = screen.getByRole("link", { name: "下载文件 results.csv" });
  expect(download.getAttribute("download")).toBe(csv.filename);
  expect(download.getAttribute("href")).toBe(csv.url);
  expect(download.querySelector(".lucide-file-spreadsheet")).toBeTruthy();
  expect(screen.queryByText("private.png")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "打开文件 plot.png" }));
  expect(useChatStore.getState().imagePreview.images).toMatchObject([{ inlineUrl: image.url }]);
  useChatStore.getState().closeImagePreview();
});

test("user supplements align with the assistant text on the left", () => {
  render(
    <ChatMessageView
      {...props}
      message={{
        id: "reply",
        role: "assistant",
        parts: [{ type: "steering-message", id: "follow-up", parts: [{ type: "text", text: "继续梳理" }] }],
      }}
    />,
  );
  const supplement = screen.getByRole("complementary", { name: "用户补充" });
  expect(supplement.contains(screen.getByText("补充"))).toBe(true);
  expect(supplement.textContent).toContain("继续梳理");
  expect(supplement.classList.contains("border-dashed")).toBe(true);
  expect(supplement.classList.contains("max-w-full")).toBe(true);
  expect(supplement.classList.contains("w-fit")).toBe(true);
  expect(supplement.classList.contains("mr-auto")).toBe(true);
  expect(supplement.classList.contains("ml-auto")).toBe(false);
});

test("a parent message delivered during a child turn uses the same left supplement as human steering", () => {
  render(
    <ChatMessageView
      {...props}
      message={{
        id: "message",
        role: "assistant",
        parts: [
          {
            type: "steering-message",
            id: "agent-message-parent:delivery_call",
            parts: [{ type: "text", text: "需要主 Agent 确认预算边界。" }],
          },
        ],
      }}
    />,
  );

  const parent = screen.getByRole("complementary", { name: "主 Agent 补充" });
  expect(parent.classList.contains("mr-auto")).toBe(true);
  expect(parent.classList.contains("ml-auto")).toBe(false);
  expect(parent.classList.contains("border-dashed")).toBe(true);
  expect(parent.classList.contains("max-w-full")).toBe(true);
  expect(parent.contains(screen.getByText("补充"))).toBe(true);
  expect(parent.textContent).toContain("需要主 Agent 确认预算边界。");
});

test("persisted local user file parts render as the shared file tag", () => {
  const onOpenWorkspaceFile = vi.fn();
  render(
    <ChatMessageView
      {...props}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      message={{
        id: "message",
        role: "user",
        parts: [
          {
            type: "file",
            mediaType: "text/plain",
            filename: "brief.txt",
            url: "file:///Users/test/session/8ca949d0/brief.txt",
          },
          { type: "text", text: "读取这个文件的内容" },
        ],
      }}
    />,
  );
  expect(screen.getByText("读取这个文件的内容")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "打开文件 brief.txt" }));
  expect(onOpenWorkspaceFile).toHaveBeenCalledWith("/Users/test/session/8ca949d0/brief.txt");
});

test("local user image parts with a desktop ref render as a file tag", () => {
  const onOpenWorkspaceFile = vi.fn();
  render(
    <ChatMessageView
      {...props}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      message={{
        id: "message",
        role: "user",
        parts: [
          {
            type: "file",
            mediaType: "image/png",
            filename: "photo.png",
            url: "data:image/png;base64,cG5n",
            providerMetadata: { desktop: { ref: "/private/attachments/photo.png" } },
          },
          { type: "text", text: "读取这个文件的内容" },
        ],
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "打开文件 photo.png" }));
  expect(useChatStore.getState().imagePreview).toMatchObject({
    open: true,
    images: [{ workspacePath: "/private/attachments/photo.png" }],
  });
  expect(onOpenWorkspaceFile).not.toHaveBeenCalled();
  expect(screen.getByText("读取这个文件的内容")).toBeTruthy();
});

test("a referenced local history image uses the session preview URL", async () => {
  const ref = "/private/attachments/photo.webp";
  const resolveWorkspaceImage = vi.fn(async () => "app://platform/__desktop_preview__/test");
  const { container } = render(
    <ChatMessageView
      {...props}
      resolveWorkspaceImage={resolveWorkspaceImage}
      message={{
        id: "message",
        role: "user",
        parts: [
          {
            type: "file",
            filename: "photo.webp",
            mediaType: "image/webp",
            url: ref,
            providerMetadata: { desktop: { ref } },
          },
          { type: "text", text: "理解这张图片" },
        ],
      }}
    />,
  );
  await waitFor(() =>
    expect(container.querySelector("img")?.getAttribute("src")).toBe("app://platform/__desktop_preview__/test"),
  );
  expect(resolveWorkspaceImage).toHaveBeenCalledWith(ref);
  fireEvent.click(screen.getByRole("button", { name: "打开文件 photo.webp" }));
  render(<ChatImagePreview sessionId="conversation" resolveWorkspaceImage={resolveWorkspaceImage} />);
  expect((await screen.findByRole("img", { name: "photo.webp" })).getAttribute("src")).toBe(
    "app://platform/__desktop_preview__/test",
  );
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
});

test("cloud and local user files share the same file tag interaction", async () => {
  const delivery = vi.spyOn(chatApi, "authorizeConversationFileDelivery").mockResolvedValue({
    url: "data:image/png;base64,cG5n",
    filename: "image.png",
    media_type: "image/png",
    asset_id: "asset",
    revision_id: "revision",
    expires_at: "",
    size_bytes: 3,
  });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:cloud-thumbnail");
  const onOpenFile = vi.fn();
  const fileId = "a".repeat(32);
  render(
    <ChatMessageView
      {...props}
      onOpenFile={onOpenFile}
      message={{
        id: "message",
        role: "user",
        parts: [
          {
            type: "file",
            mediaType: "image/png",
            filename: "image.png",
            url: `/api/chat-server/conversations/conversation/files/${fileId}/content`,
          },
          { type: "text", text: "阅读理解这个图片的内容" },
        ],
      }}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "打开文件 image.png" }));
  expect(useChatStore.getState().imagePreview).toMatchObject({ open: true, images: [{ fileId }] });
  expect(onOpenFile).not.toHaveBeenCalled();
  try {
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "打开文件 image.png" }).querySelector("img")?.getAttribute("src")).toBe(
        "blob:cloud-thumbnail",
      ),
    );
    expect(delivery).toHaveBeenCalledWith("conversation", fileId, { max_dim: 192 });
    create.mockReturnValue("blob:full-image");
    render(<ChatImagePreview sessionId="conversation" />);
    expect((await screen.findByRole("img", { name: "image.png" })).getAttribute("src")).toBe("blob:full-image");
    expect(delivery).toHaveBeenCalledWith("conversation", fileId, undefined);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  } finally {
    create.mockRestore();
    delivery.mockRestore();
  }
  expect(screen.queryByText("附件无效")).toBeNull();
  expect(screen.getByText("阅读理解这个图片的内容")).toBeTruthy();
});

test("a running tool opens and closes when it completes", async () => {
  const view = render(message(running));
  expect((await screen.findByRole("button", { name: /fetch\s*执行中/ })).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText(/raw-input/)).toBeTruthy();

  view.rerender(message({ ...running, state: "output-available", output: { result: "raw-output" } }));
  const trigger = screen.getByRole("button", { name: /fetch\s*已完成/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText(/raw-output/)).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByText(/raw-input/)).toBeTruthy();
  expect(screen.getByText(/raw-output/)).toBeTruthy();
});

test("preliminary terminal output remains open until the tool reaches a final state", async () => {
  const preliminary: DynamicToolUIPart = {
    ...running,
    toolName: "bash",
    state: "output-available",
    preliminary: true,
    input: { command: "test" },
    output: { output: "partial" },
    toolMetadata: { agent: { uiKind: "terminal" } },
  };
  const view = render(message(preliminary));
  const trigger = await screen.findByRole("button", { name: /test.*执行中/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");

  view.rerender(message({ ...preliminary, preliminary: false, output: { output: "done", exit_code: 0 } }));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("each running tool opens from its own lifecycle state", async () => {
  const view = render(
    <ChatMessageView
      {...props}
      message={{
        id: "message",
        role: "assistant",
        parts: [{ ...running, toolCallId: "older", input: { query: "older-input" } }],
      }}
    />,
  );
  expect((await screen.findByRole("button", { name: /fetch\s*执行中/ })).getAttribute("aria-expanded")).toBe("true");

  view.rerender(
    <ChatMessageView
      {...props}
      message={{
        id: "message",
        role: "assistant",
        parts: [
          { ...running, toolCallId: "older", input: { query: "older-input" } },
          { ...running, toolCallId: "newer", input: { query: "newer-input" } },
        ],
      }}
    />,
  );

  const triggers = await screen.findAllByRole("button", { name: /fetch\s*执行中/ });
  expect(triggers[0]?.getAttribute("aria-expanded")).toBe("true");
  expect(triggers[1]?.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText(/older-input/)).toBeTruthy();
  expect(screen.getByText(/newer-input/)).toBeTruthy();
});

test("completion closes a tool even after a user opened it", async () => {
  const view = render(message(running));
  const runningTrigger = await screen.findByRole("button", { name: /fetch\s*执行中/ });
  fireEvent.click(runningTrigger);
  fireEvent.click(runningTrigger);
  view.rerender(message({ ...running, state: "output-available", output: "raw-output" }));
  const completedTrigger = screen.getByRole("button", { name: /fetch\s*已完成/ });
  expect(completedTrigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(completedTrigger);
  expect(screen.getByText("raw-output")).toBeTruthy();
});

test("required approval submits its exact accept and decline options", async () => {
  submitInteraction.mockClear();
  const view = render(
    <SessionApproval binding={bindingFor("message", "tool")} controller={interactionController} source="主 Agent" />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "允许一次" }));
  expect(submitInteraction).toHaveBeenCalledWith(bindingFor("message", "tool"), { optionId: "allow" });

  submitInteraction.mockClear();
  view.rerender(
    <SessionApproval
      binding={bindingFor("message", "declined")}
      controller={interactionController}
      source="主 Agent"
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "拒绝" }));
  expect(submitInteraction).toHaveBeenCalledWith(bindingFor("message", "declined"), { optionId: "deny" });
});

test("a regular tool approval can grant its endpoint for the session", async () => {
  submitInteraction.mockClear();
  render(
    <SessionApproval binding={bindingFor("message", "tool")} controller={interactionController} source="主 Agent" />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "更多批准选项" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "允许本会话" }));
  expect(submitInteraction).toHaveBeenCalledWith(bindingFor("message", "tool"), { optionId: "allow-session" });
});

test("tool cards show approval status without embedding approval controls", async () => {
  render(message({ ...running, state: "approval-requested", approval: { id: "interaction-tool" } }));
  expect(await screen.findByText("等待你在主会话中审批。")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
});

test("a session permission grant comes from the user's explicit approval choice", async () => {
  submitInteraction.mockClear();
  render(
    <SessionApproval
      binding={{
        ...bindingFor("message", running.toolCallId),
        request: { kind: "permission-grant", prompt: "Grant workspace access?" },
      }}
      controller={interactionController}
      source="主 Agent"
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "更多批准选项" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "允许本会话" }));
  expect(submitInteraction).toHaveBeenCalledWith(
    expect.objectContaining({ sourceSessionId: "session", interactionId: "interaction-tool" }),
    {
      optionId: "allow",
      data: { scope: "session" },
    },
  );
});

test("a previous approval for the same Bash card cannot answer a new connection", () => {
  render(message({ ...running, state: "approval-requested", approval: { id: "next-connection" } }));
  expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
});

test("an approval without an exact display binding is not actionable", async () => {
  render(
    <ChatMessageView
      {...props}
      interactionController={{ ...interactionController, bindingsFor: () => [] }}
      message={{
        id: "message",
        role: "assistant",
        parts: [{ ...running, state: "approval-requested", approval: { id: "interaction-tool" } }],
      }}
    />,
  );
  expect(await screen.findByText("等待你在主会话中审批。")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
});

test("tool failure stays collapsed until the user inspects it", async () => {
  render(message({ ...running, state: "output-error", errorText: "连接超时" }));
  const trigger = await screen.findByRole("button", { name: /fetch\s*失败/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("连接超时")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByText("连接超时")).toBeTruthy();
});

test("durable message failure remains visible after the live stream is gone", () => {
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{
        id: "failed-message",
        role: "assistant",
        parts: [],
        metadata: {
          runId: "failed-run",
          providerId: "provider",
          model: "model",
          status: "failed",
          historyRevision: 3,
        },
      }}
    />,
  );

  expect(screen.getByRole("alert").textContent).toContain("本次生成失败");
});

test("tool metadata cannot hide a tool call", async () => {
  render(
    message({
      ...running,
      toolName: "previously_internal",
      toolMetadata: { agent: { visibility: "internal" } },
    }),
  );
  expect(await screen.findByRole("button", { name: /previously_internal\s*执行中/ })).toBeTruthy();
});

test("successful todo snapshots leave the transcript while pending approval points to the root", async () => {
  render(
    <ChatMessageView
      {...props}
      message={{
        id: "message",
        role: "assistant",
        parts: [
          {
            type: "tool-update_plan",
            toolCallId: "older-todo",
            state: "output-available",
            input: {},
            toolMetadata: { agent: { uiKind: "todo-list" } },
            output: {
              ok: true,
              status: "completed",
              data: { plan: [{ step: "旧计划", status: "completed" }] },
            },
          },
          {
            type: "tool-update_plan",
            toolCallId: "newer-todo",
            state: "output-available",
            input: {},
            toolMetadata: { agent: { uiKind: "todo-list" } },
            output: {
              ok: true,
              status: "completed",
              data: { plan: [{ step: "新计划", status: "completed" }] },
            },
          },
          {
            type: "tool-update_plan",
            toolCallId: "awaiting-approval",
            state: "approval-requested",
            input: {},
            toolMetadata: { agent: { uiKind: "todo-list" } },
            approval: { id: "interaction-awaiting-approval" },
          },
        ],
      }}
    />,
  );
  expect(screen.queryByText("新计划")).toBeNull();
  expect(screen.queryByText("旧计划")).toBeNull();
  submitInteraction.mockClear();
  expect(await screen.findByText("等待你在主会话中审批。")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
  expect(submitInteraction).not.toHaveBeenCalled();
});

test("structured tool failures drive the native header state", async () => {
  render(
    message({
      ...running,
      state: "output-available",
      output: {
        ok: false,
        status: "failed",
        error: { code: "provider_failed", message: "上游服务失败", retryable: true },
      },
    }),
  );
  const trigger = await screen.findByRole("button", { name: /fetch\s*失败/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("上游服务失败")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByText("上游服务失败")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /fetch\s*已完成/ })).toBeNull();
});

test("cloud upload stays observable alongside the final file link", () => {
  const fileId = "a".repeat(32);
  const file = {
    file_id: fileId,
    filename: "demo.js",
    title: "demo.js",
    media_type: "text/javascript",
    etag: `"${"b".repeat(32)}"`,
    updated: false,
    workspace_path: "/workspace/src/demo.js",
  };
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      onOpenWorkspaceFile={undefined}
      message={{
        id: "message",
        metadata: { status: "completed" },
        role: "assistant",
        parts: [
          {
            type: "tool-upload_artifacts",
            toolCallId: "save",
            state: "output-available",
            input: {},
            toolMetadata: { agent: { uiKind: "artifact" } },
            output: {
              ok: true,
              status: "completed",
              data: { files: [file] },
            },
          },
          { type: "data-file", id: fileId, data: file },
        ],
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /执行过程/ }));
  expect(screen.getByRole("button", { name: /upload_artifacts\s*已完成/ })).toBeTruthy();
  expect(screen.getAllByText("demo.js")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "打开文件 demo.js" }));
  expect(props.onOpenFile).toHaveBeenCalledWith(fileId);
});

test("generated media stays observable alongside one final file link without a preview card", () => {
  const fileId = "e".repeat(32);
  const file = {
    file_id: fileId,
    filename: "sunset.png",
    title: "sunset.png",
    media_type: "image/png",
    etag: `"${"f".repeat(32)}"`,
    updated: false,
    workspace_path: "/workspace/generated-media/sunset.png",
  };
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{
        id: "message",
        metadata: { status: "completed" },
        role: "assistant",
        parts: [
          {
            type: "tool-generate_images",
            toolCallId: "image",
            state: "output-available",
            input: { prompts: ["sunset"] },
            toolMetadata: { agent: { uiKind: "artifact" } },
            output: {
              ok: true,
              status: "completed",
              data: { files: [{ ...file, size_bytes: 3 }] },
            },
          },
          { type: "data-file", id: fileId, data: file },
        ],
      }}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: /执行过程/ }));
  expect(screen.getByRole("button", { name: /generate_images\s*已完成/ })).toBeTruthy();
  expect(screen.getAllByText("sunset.png")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "预览" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "打开文件 sunset.png" }));
  expect(useChatStore.getState().imagePreview).toMatchObject({
    open: true,
    images: [{ fileId, workspacePath: file.workspace_path }],
  });
});

test("artifact metadata never replaces the observable tool shell with a preview card", () => {
  render(
    message({
      ...running,
      toolName: "publish_artifact",
      state: "output-available",
      toolMetadata: { agent: { uiKind: "artifact" } },
      output: {
        ok: true,
        status: "completed",
        data: { document_id: "document", filename: "report.md", title: "Report" },
      },
    }),
  );
  expect(screen.getByRole("button", { name: /publish_artifact\s*已完成/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "预览" })).toBeNull();
});

test("cloud file data opens the durable conversation file", () => {
  const fileId = "c".repeat(32);
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      onOpenWorkspaceFile={undefined}
      message={{
        id: "message",
        metadata: { status: "completed" },
        role: "assistant",
        parts: [
          {
            type: "data-file",
            id: fileId,
            data: {
              file_id: fileId,
              filename: "report.md",
              title: "Report",
              media_type: "text/markdown",
              etag: `"${"d".repeat(32)}"`,
              updated: false,
              workspace_path: "/workspace/report.md",
            },
          },
        ],
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "打开文件 Report" }));
  expect(props.onOpenFile).toHaveBeenCalledWith(fileId);
});

test("reasoning files stay in a separate disclosure instead of becoming final attachments", () => {
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{
        id: "message",
        role: "assistant",
        parts: [
          {
            type: "reasoning-file",
            mediaType: "application/pdf",
            url: "/api/chat-server/conversations/conversation/documents/reasoning/content?document_id=reasoning",
          },
        ],
      }}
    />,
  );
  const trigger = screen.getByRole("button", { name: "推理附件" });
  expect(screen.queryByRole("button", { name: "打开文件 附件" })).toBeNull();
  fireEvent.click(trigger);
  const link = screen.getByRole("button", { name: "打开文件 附件" });
  expect(link.querySelector(".lucide-file-text")).toBeTruthy();
  fireEvent.click(link);
  expect(props.onOpenArtifact).toHaveBeenCalledWith("reasoning");
  expect(screen.queryByText("思考过程")).toBeNull();
});

test.each(["user", "assistant"] as const)(
  "copies %s text when clipboard access is unavailable or denied",
  async (role) => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const exec = Object.getOwnPropertyDescriptor(document, "execCommand");
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: role === "user" ? undefined : { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: (command: string) => {
        expect(command).toBe("copy");
        const input = document.activeElement as HTMLTextAreaElement;
        copied.push(input.value.slice(input.selectionStart, input.selectionEnd));
        return true;
      },
    });
    try {
      render(
        <ChatMessageView
          {...props}
          streaming={false}
          message={{ id: role, role, parts: [{ type: "text", text: "第一行\n第二行" }] }}
        />,
      );
      const button = screen.getByRole("button", { name: "复制消息" });
      button.focus();
      fireEvent.click(button);
      await screen.findByRole("button", { name: "已复制" });
      expect(copied).toEqual(["第一行\n第二行"]);
      expect(document.activeElement).toBe(button);
      expect(document.querySelector("textarea")).toBeNull();
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
      if (exec) Object.defineProperty(document, "execCommand", exec);
      else Reflect.deleteProperty(document, "execCommand");
    }
  },
);

test("cancel discards a message draft and Escape respects composition and returns focus", () => {
  const onEditMessage = vi.fn();
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{ id: "short", role: "user", parts: [{ type: "text", text: "原文" }] }}
      onEditMessage={onEditMessage}
    />,
  );
  const edit = () => screen.getByRole("button", { name: "编辑消息" });
  const editor = () => screen.getByRole("textbox", { name: "编辑消息" }) as HTMLTextAreaElement;
  fireEvent.click(edit());
  fireEvent.change(editor(), { target: { value: "放弃的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  fireEvent.click(edit());
  expect(editor().value).toBe("原文");
  expect(document.activeElement).toBe(editor());
  fireEvent.keyDown(editor(), { key: "Escape", isComposing: true });
  expect(document.activeElement).toBe(editor());
  fireEvent.keyDown(editor(), { key: "Escape" });
  expect(document.activeElement).toBe(edit());
  expect(onEditMessage).not.toHaveBeenCalled();
});

test("a failed edit keeps the draft and clears the error on cancel", async () => {
  const onEditMessage = vi.fn().mockRejectedValue(new Error("保存失败"));
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{ id: "retry", role: "user", parts: [{ type: "text", text: "原文" }] }}
      onEditMessage={onEditMessage}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑消息" }));
  expect(screen.queryByRole("button", { name: "编辑消息" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "保存并重新生成" }));
  expect((await screen.findByRole("alert")).textContent).toBe("保存失败");
  expect(screen.getByDisplayValue("草稿")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(onEditMessage).toHaveBeenCalledTimes(1);
});

test("message actions keep copy, edit, regenerate, checkpoint, and branch operations beside the message", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const onEditMessage = vi.fn(async () => {});
  const onRegenerate = vi.fn(async () => {});
  const onSelectBranch = vi.fn(async () => {});
  const onFork = vi.fn(async () => {});
  const view = render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{ id: "user", role: "user", parts: [{ type: "text", text: "旧问题" }] }}
      onEditMessage={onEditMessage}
    />,
  );
  const userToolbar = view.container.querySelector('[data-slot="message-toolbar"]');
  const userTurnContent = userToolbar?.closest('[data-slot="message-turn-content"]');
  expect(userTurnContent?.classList.contains("ml-auto")).toBe(true);
  expect(userTurnContent?.classList.contains("w-fit")).toBe(true);
  expect(userTurnContent?.querySelector('[data-slot="message-content"]')).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("旧问题"));
  expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "编辑消息" }));
  fireEvent.change(screen.getByRole("textbox", { name: "编辑消息" }), { target: { value: "新问题" } });
  fireEvent.click(screen.getByRole("button", { name: "保存并重新生成" }));
  await waitFor(() => expect(onEditMessage).toHaveBeenCalledWith("user", [{ type: "text", text: "新问题" }]));

  view.rerender(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{ id: "assistant-b", role: "assistant", parts: [{ type: "text", text: "候选 B" }] }}
      branch={{
        parent_message_id: "user",
        selected_message_id: "assistant-b",
        candidates: [
          { message_id: "assistant-a", leaf_message_id: "leaf-a", role: "assistant", created_at: "2026-01-01" },
          { message_id: "assistant-b", leaf_message_id: "leaf-b", role: "assistant", created_at: "2026-01-02" },
        ],
      }}
      onRegenerate={onRegenerate}
      onSelectBranch={onSelectBranch}
      onFork={onFork}
    />,
  );
  expect(screen.queryByRole("button", { name: "点赞" })).toBeNull();
  expect(screen.queryByRole("button", { name: "点踩" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
  await waitFor(() => expect(onRegenerate).toHaveBeenCalledWith("assistant-b"));
  const previous = screen.getByRole("button", { name: "上一个分支" });
  await waitFor(() => expect(previous.matches(":disabled, [aria-disabled=true]")).toBe(false));
  fireEvent.click(previous);
  await waitFor(() => expect(onSelectBranch).toHaveBeenCalledWith("leaf-a"));
  fireEvent.click(screen.getByRole("button", { name: "从此处创建分支" }));
  await waitFor(() => expect(onFork).toHaveBeenCalledWith("assistant-b"));
});

test("native tool title and preliminary output remain visibly in progress", async () => {
  const part: DynamicToolUIPart = {
    ...running,
    title: "读取证据",
    state: "output-available",
    output: { progress: 1 },
    preliminary: true,
  };
  const view = render(message(part));
  expect(await screen.findByRole("button", { name: /读取证据\s*执行中/ })).toBeTruthy();
  expect(screen.queryByText("已完成")).toBeNull();
  view.rerender(message({ ...part, preliminary: false }));
  expect(screen.getByRole("button", { name: /读取证据\s*已完成/ })).toBeTruthy();
});

test.each(["browser__code_mode", "desktop__sequence"])(
  "shows live progress for %s even when collapsed",
  async (toolName) => {
    const part: DynamicToolUIPart = {
      ...running,
      toolName,
      toolMetadata: { agent: { source: "extension" } },
      state: "output-available",
      preliminary: true,
      input: { js: "private program" },
      output: { ok: true, status: "running", progress: { progress: 1, message: "等待控件启用", extra: "private" } },
    };
    const view = render(message(part));
    const header = await screen.findByRole("button", { name: /等待控件启用/ });
    expect(screen.getByRole("status").textContent).toContain("第 2 步");
    expect(view.container.textContent).not.toContain("private");
    fireEvent.click(header);
    view.rerender(
      message({ ...part, output: { ok: true, status: "running", progress: { progress: 1, message: "正在点击" } } }),
    );
    expect(screen.getByRole("button", { name: /正在点击/ })).toBe(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    view.rerender(message({ ...part, preliminary: false, output: { ok: true, status: "completed", data: {} } }));
    expect(screen.getByRole("button", { name: /已完成/ })).toBe(header);
    expect(screen.queryByText(/正在点击/)).toBeNull();
  },
);

test.each([false, true])(
  "MCP progress replaces only its snapshot and waits for a final output (search=%s)",
  async (search) => {
    const part: DynamicToolUIPart = {
      ...running,
      toolName: "mcp__library__read",
      title: "读取资料",
      toolMetadata: { agent: { source: "mcp", ...(search && { sourceProjection: { kind: "document-results" } }) } },
    };
    const snapshot = (progress: number, text: string, total?: number) =>
      message({
        ...part,
        state: "output-available",
        preliminary: true,
        output: { ok: true, status: "running", progress: { progress, total, message: text, extra: "private" } },
      });
    const view = render(message(part));
    const trigger = await screen.findByRole("button", { name: /执行中/ });
    view.rerender(snapshot(0, "正在连接"));
    expect(screen.getByText("正在连接")).toBeTruthy();
    expect(screen.getByText("0")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    view.rerender(snapshot(1.5, "正在读取资料", 3));
    expect(screen.queryByText("正在连接")).toBeNull();
    expect(screen.getByText("1.5 / 3")).toBeTruthy();
    const bar = screen.getByRole("progressbar", { name: "工具进度" });
    expect(bar.getAttribute("aria-valuenow")).toBe("1.5");
    expect(bar.getAttribute("aria-valuemax")).toBe("3");
    expect(view.container.textContent).not.toContain("private");
    expect(view.container.querySelector("pre")).toBeNull();
    view.rerender(snapshot(3, "正在整理结果", 3));
    expect(screen.getByRole("button", { name: /执行中/ })).toBe(trigger);
    expect(screen.getByRole("progressbar")).toBe(bar);
    expect(screen.getByText("正在整理结果")).toBeTruthy();
    expect(screen.queryByText("已完成")).toBeNull();
    fireEvent.click(trigger);
    view.rerender(snapshot(3, "正在返回资料", 3));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    view.rerender(
      message({
        ...part,
        state: "output-available",
        output: { ok: true, status: "completed", data: { structuredContent: { results: [{ title: "资料一" }] } } },
      }),
    );
    expect(screen.getByRole("button", { name: /已完成/ })).toBe(trigger);
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.click(trigger);
    expect(await screen.findByText(/资料一/)).toBeTruthy();
    expect(screen.queryByText("正在返回资料")).toBeNull();
  },
);

test("an aborted MCP call clears progress, including a message-only update at the same count", async () => {
  const part: DynamicToolUIPart = { ...running, toolMetadata: { agent: { source: "mcp" } } };
  const progress = (text: string) =>
    message({
      ...part,
      state: "output-available",
      preliminary: true,
      output: { ok: true, status: "running", progress: { progress: 2, message: text } },
    });
  const view = render(progress("读取中"));
  await screen.findByText("读取中");
  view.rerender(progress("正在校验"));
  expect(screen.getByText("正在校验")).toBeTruthy();
  expect(screen.queryByText("读取中")).toBeNull();
  view.rerender(message({ ...part, state: "output-error", errorText: "请求已取消" }));
  fireEvent.click(screen.getByRole("button", { name: /失败/ }));
  expect(await screen.findByText("请求已取消")).toBeTruthy();
  expect(screen.queryByText("正在校验")).toBeNull();
  expect(screen.queryByText("已完成")).toBeNull();
});

test("an automatic rejection explains why the tool could not execute", async () => {
  render(
    message({
      ...running,
      state: "output-denied",
      approval: {
        id: "decision",
        approved: false,
        isAutomatic: true,
        reason: "patch hunk must contain a change",
      },
    }),
  );
  const trigger = screen.getByRole("button", { name: /fetch.*已拒绝/ });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  expect(await screen.findByText("patch hunk must contain a change")).toBeTruthy();
  expect(screen.getByText("工具调用被自动拒绝。")).toBeTruthy();
});

test("sources wait for the reply to finish and appear with feedback actions", () => {
  const save = vi.fn(async () => {});
  const view = (streaming: boolean) => (
    <ChatMessageView
      {...props}
      streaming={streaming}
      onFeedback={save}
      message={{
        id: "sources",
        role: "assistant",
        parts: [
          { type: "source-url", sourceId: "1", url: "https://example.com/doc", title: "Guide | example.com" },
          { type: "source-url", sourceId: "2", url: "https://example.com/doc" },
          { type: "source-url", sourceId: "3", url: "https://docs.example.org/help" },
        ],
      }}
    />
  );
  const { rerender } = render(view(true));
  expect(screen.queryByRole("button", { name: "查看 2 个来源" })).toBeNull();
  expect(screen.queryByRole("button", { name: "点赞" })).toBeNull();

  rerender(view(false));
  const trigger = screen.getByRole("button", { name: "查看 2 个来源" });
  expect(screen.getByRole("button", { name: "点赞" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "点踩" })).toBeTruthy();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getAllByRole("link")).toHaveLength(2);
  expect(screen.getByRole("link", { name: /Guide \| example.com/ }).getAttribute("target")).toBe("_blank");
  expect(screen.getByRole("link", { name: /docs.example.org/ }).getAttribute("href")).toBe(
    "https://docs.example.org/help",
  );
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("a stable virtual image row opens the current gallery after a later image appears", () => {
  const first = {
    type: "file",
    filename: "one.png",
    mediaType: "image/png",
    url: "data:image/png;base64,YQ==",
  } as const;
  const second = { ...first, filename: "two.png", url: "data:image/png;base64,Yg==" };
  const row = (images: ChatMessageViewProps["message"]["parts"]) => (
    <ChatMessageView
      {...props}
      partIndex={0}
      showFooter={false}
      message={{ id: "gallery", role: "assistant", parts: images }}
    />
  );
  const view = render(row([first]));
  const button = screen.getByRole("button", { name: "打开文件 one.png" });
  view.rerender(row([{ ...first }, second]));
  expect(screen.getByRole("button", { name: "打开文件 one.png" })).toBe(button);
  fireEvent.click(button);
  expect(useChatStore.getState().imagePreview).toMatchObject({
    index: 0,
    images: [{ inlineUrl: first.url }, { inlineUrl: second.url }],
  });
  useChatStore.getState().closeImagePreview();
});

test("a local image attachment uses the shared file tag and opens the preview", () => {
  const url = "data:image/png;base64,aGVsbG8=";
  render(
    <ChatMessageView
      {...props}
      onOpenArtifact={undefined}
      message={{
        id: "local-image",
        role: "user",
        parts: [{ type: "file", filename: "local.png", mediaType: "image/png", url }],
      }}
    />,
  );
  const tag = screen.getByRole("button", { name: "打开文件 local.png" });
  fireEvent.click(tag);
  expect(useChatStore.getState().imagePreview).toMatchObject({ open: true, images: [{ inlineUrl: url }] });
  useChatStore.getState().closeImagePreview();
});

test("feedback uses the displayed reply ID and preserves its confirmed vote on failure", async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const view = (rating?: "up" | "down", streaming = false) => (
    <ChatMessageView
      {...props}
      message={{ id: "candidate-b", role: "assistant", parts: [{ type: "text", text: "答复" }] }}
      streaming={streaming}
      rating={rating}
      onFeedback={save}
    />
  );
  const { rerender } = render(view("up", true));
  expect(screen.queryByRole("button", { name: "点赞" })).toBeNull();
  rerender(view("up"));
  const up = screen.getByRole("button", { name: "点赞" });
  const down = screen.getByRole("button", { name: "点踩" });
  expect(up.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(down);
  expect((await screen.findByRole("alert")).textContent).toBe("评价保存失败，请重试");
  expect(up.getAttribute("aria-pressed")).toBe("true");
  expect(save).toHaveBeenCalledWith("candidate-b", "down");
  fireEvent.click(up);
  await waitFor(() => expect(save).toHaveBeenCalledWith("candidate-b", null));
});

test("feedback persistence does not put regeneration into its busy state", async () => {
  let finishFeedback!: () => void;
  const save = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishFeedback = resolve;
      }),
  );
  const regenerate = vi.fn(async () => {});
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{ id: "assistant", role: "assistant", parts: [{ type: "text", text: "答复" }] }}
      onFeedback={save}
      onRegenerate={regenerate}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "点赞" }));
  expect(screen.getByRole("button", { name: "重新生成" }).querySelector('[data-slot="spinner"]')).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
  await waitFor(() => expect(regenerate).toHaveBeenCalledWith("assistant"));
  finishFeedback();
  await waitFor(() => expect(save).toHaveBeenCalledWith("assistant", "up"));
});

test("Turn duration appears once before the reply on finish and after reopening", () => {
  const reply: ChatMessageViewProps["message"] = {
    id: "assistant",
    role: "assistant",
    parts: [{ type: "text", text: "答复" }],
    metadata: { status: "streaming" },
  };
  const live = render(<ChatMessageView {...props} message={reply} />);
  expect(screen.queryByText(/已执行|用时|耗时/)).toBeNull();

  const completed = (
    <ChatMessageView
      {...props}
      streaming={false}
      message={{
        ...reply,
        metadata: {
          startedAt: "2026-01-01T00:00:00.000Z",
          completedAt: "2026-01-01T00:00:02.000Z",
          durationMs: 65_000,
          status: "completed",
        },
      }}
    />
  );
  live.rerender(completed);
  const duration = screen.getByText("用时 1 分 5 秒");
  expect(duration.compareDocumentPosition(screen.getByText("答复")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  live.unmount();

  render(completed);
  expect(screen.getByText("用时 1 分 5 秒")).toBeTruthy();
});

test.each([
  {},
  { startedAt: "2026-01-01T00:00:00Z" },
  { startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:05Z" },
  { durationMs: -1 },
])("a historical reply with incomplete or invalid timing omits the duration (%j)", (metadata) => {
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{ id: "assistant", role: "assistant", parts: [{ type: "text", text: "答复" }], metadata }}
    />,
  );
  expect(screen.getByText("答复")).toBeTruthy();
  expect(screen.queryByText(/用时/)).toBeNull();
});

test("renders the host's warning once without a failure or recovery action", () => {
  const notice = {
    level: "warning",
    code: "USER_TOKEN_QUOTA_EXCEEDED",
    message: "当前可用额度不足，请联系管理员。",
  } as const;
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{ id: "assistant", role: "assistant", parts: [], metadata: { status: "failed", notice } }}
    />,
  );
  expect(screen.getByRole("status").textContent).toBe(notice.message);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("本次生成失败")).toBeNull();
  expect(screen.queryByText("恢复与同步")).toBeNull();
  expect(screen.queryByText("重试请求")).toBeNull();
});

test("keeps the host's diagnostic on a failed historical reply", () => {
  const notice = { level: "error", code: "model_stream_interrupted", message: "模型响应协议错误" } as const;
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{ id: "assistant", role: "assistant", parts: [], metadata: { status: "failed", notice } }}
    />,
  );
  expect(screen.getByRole("alert").textContent).toContain(notice.message);
});

test.each(["failed", "cancelled"] as const)("a %s Turn keeps its duration alongside the outcome", (status) => {
  render(
    <ChatMessageView
      {...props}
      streaming={false}
      message={{
        id: "assistant",
        role: "assistant",
        parts: [],
        metadata: { status, durationMs: 25_000 },
      }}
    />,
  );
  expect(screen.getByText("用时 25 秒")).toBeTruthy();
  expect(screen.getByText(status === "failed" ? /本次生成失败/ : /本次生成已停止/)).toBeTruthy();
});

test.each([
  ["document-results", "知识库检索", { structuredContent: { results: [{ title: "员工手册", content: "考勤说明" }] } }],
  ["url-results", "网页检索", { results: [{ title: "员工手册", snippet: "考勤说明" }] }],
] as const)("renders %s as one collapsed search with readable passages", (kind, label, data) => {
  render(
    message({
      ...running,
      state: "output-available",
      toolMetadata: { agent: { sourceProjection: { kind } } },
      output: { ok: true, status: "completed", data },
    }),
  );
  const trigger = screen.getByRole("button", { name: new RegExp(label) });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(screen.getByText("员工手册")).toBeTruthy();
  expect(screen.getByText("考勤说明")).toBeTruthy();
});

test("an assistant segment renders only its selected tool part", async () => {
  const parts: ChatMessageViewProps["message"]["parts"] = [
    {
      type: "dynamic-tool",
      toolName: "confirm",
      toolCallId: "pending",
      state: "approval-requested",
      input: {},
      approval: { id: "p" },
    },
    ...Array.from({ length: 100 }, (_, i) => ({
      type: "dynamic-tool" as const,
      toolName: "read_" + i,
      toolCallId: String(i),
      state: "output-available" as const,
      input: {},
      output: { ok: true },
    })),
  ];
  render(
    <ChatMessageView
      {...props}
      message={{ id: "long", role: "assistant", parts }}
      partIndex={100}
      showHeader={false}
      showFooter={false}
    />,
  );
  expect(await screen.findByRole("button", { name: /read_99/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
  expect(screen.getAllByRole("button", { name: /read_\d+/ })).toHaveLength(1);
});

test("a desktop screenshot uses only the shared published link in the reply", () => {
  const file = {
    file_id: "d".repeat(32),
    filename: "window.png",
    title: "window.png",
    media_type: "image/png",
    workspace_path: "screenshots/window.png",
    etag: '"' + "a".repeat(32) + '"',
    updated: false,
  };
  const capture: DynamicToolUIPart = {
    ...running,
    toolName: "desktop__screenshot",
    input: { app: "Calculator" },
    state: "output-available",
    toolMetadata: { agent: { uiKind: "artifact" } },
    output: { ok: true, status: "completed", data: { files: [file] } },
  };
  render(
    <ChatMessageView
      {...props}
      message={{
        id: "message",
        role: "assistant",
        parts: [
          capture,
          { type: "data-file", id: file.file_id, data: file },
          { type: "text", text: "![计算器窗口](./screenshots/window.png)" },
        ],
      }}
    />,
  );
  const [link] = screen.getAllByRole("button", { name: /^打开文件/ });
  expect(link.textContent).toBe("计算器窗口");
  expect(screen.queryByRole("img")).toBeNull();
  fireEvent.click(link);
  expect(useChatStore.getState().imagePreview).toMatchObject({
    open: true,
    images: [{ workspacePath: file.workspace_path }],
  });
  useChatStore.getState().closeImagePreview();
});
