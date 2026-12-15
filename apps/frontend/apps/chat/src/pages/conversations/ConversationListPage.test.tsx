import type { PromptInputValue } from "@repo/ai-elements/prompt-input";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderReact, screen, waitFor } from "@testing-library/react";
import type * as Router from "react-router-dom";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ConversationListPage } from "./ConversationListPage";

function render(
  element: React.ReactElement,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return renderReact(element, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

vi.stubGlobal(
  "ResizeObserver",
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
Element.prototype.scrollIntoView = vi.fn();

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  local: vi.fn(),
  list: vi.fn(),
  info: vi.fn(),
  discardEmpty: vi.fn(),
  selectWorkspace: vi.fn(),
  send: vi.fn(),
  navigate: vi.fn(),
  upload: vi.fn(),
  providers: vi.fn(),
  desktop: false,
}));
vi.mock("@repo/api/chat", () => ({ createConversation: mocks.create }));
vi.mock("@repo/api/ai-gateway", () => ({ listProviders: mocks.providers }));
vi.mock("@repo/ai-elements/conversation/lib/upload-conversation-file", () => ({
  uploadConversationFile: mocks.upload,
}));
vi.mock("@repo/shared/desktop", () => {
  const bridge = {
    createSession: mocks.local,
    info: mocks.info,
    listProjects: mocks.list,
    discardEmpty: mocks.discardEmpty,
    selectWorkspace: mocks.selectWorkspace,
    send: mocks.send,
  };
  return { getDesktopBridge: () => (mocks.desktop ? bridge : null) };
});
vi.mock("react-router-dom", async (original) => ({
  ...(await original<typeof Router>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock("@repo/ai-elements/conversation/components/ChatPromptInput", () => ({
  ChatPromptInput: ({
    footerStartRender,
    footerEndRender,
    onSubmit,
    maxFiles,
    disabled,
    loading,
  }: {
    footerStartRender?: () => React.ReactNode;
    footerEndRender?: () => React.ReactNode;
    onSubmit: (value: PromptInputValue) => void;
    maxFiles?: number;
    disabled?: boolean;
    loading?: boolean;
  }) => (
    <div data-testid="new-composer" data-disabled={String(Boolean(disabled))} data-loading={String(Boolean(loading))}>
      <span data-testid="max-files">{maxFiles}</span>
      {footerStartRender?.()}
      {footerEndRender?.()}
      <button
        onClick={() => onSubmit({ text: "hello", segments: [{ type: "text", text: "hello" }], tokens: [], files: {} })}
      >
        发送测试
      </button>
      <button
        onClick={() => {
          const file = new File(["content"], "brief.md", { type: "text/markdown" });
          const token = { id: "file-token", kind: "file", label: file.name, mime: file.type };
          onSubmit({
            text: "[[file-token]]",
            segments: [{ type: "token", token }],
            tokens: [token],
            files: { [token.id]: file },
          });
        }}
      >
        发送附件测试
      </button>
    </div>
  ),
}));
vi.mock("./DesktopNewConversationPrompt", () => ({
  DesktopNewConversationPrompt: ({
    location,
    project,
    onLocationChange,
    onSubmit,
    footerStartRender,
    footerEndRender,
  }: {
    location: "cloud" | "local";
    project: string | null;
    onLocationChange: (location: "cloud" | "local") => void;
    onSubmit: (value: PromptInputValue) => void;
    footerStartRender?: () => React.ReactNode;
    footerEndRender?: () => React.ReactNode;
  }) => (
    <div data-testid="desktop-new-conversation-editor">
      <button role="combobox" aria-label="执行位置">
        {location === "local" ? "此计算机" : "云端"}
      </button>
      <button aria-label="选择项目">{project?.split("/").at(-1) ?? "选择项目"}</button>
      <button onClick={() => onLocationChange("local")}>切换到此计算机</button>
      <button onClick={() => onLocationChange("cloud")}>切换到云端</button>
      {footerStartRender?.()}
      {footerEndRender?.()}
      <button
        onClick={() => onSubmit({ text: "hello", segments: [{ type: "text", text: "hello" }], tokens: [], files: {} })}
      >
        发送测试
      </button>
    </div>
  ),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.desktop = false;
  mocks.create.mockResolvedValue({ id: "cloud" });
  mocks.local.mockResolvedValue({ id: "local" });
  mocks.list.mockResolvedValue(["/projects/comer"]);
  mocks.info.mockResolvedValue({ platform: "darwin", localAvailable: true, origin: "app://platform" });
  mocks.selectWorkspace.mockResolvedValue("/projects/new-project");
  mocks.send.mockResolvedValue(undefined);
  mocks.discardEmpty.mockResolvedValue(true);
  mocks.upload.mockResolvedValue({ id: "upload", filename: "brief.md", mime_type: "text/markdown" });
  mocks.providers.mockResolvedValue([
    {
      id: "cloud-model",
      model: "ark-model",
      provider_kind: "chat",
      is_enabled: true,
      is_default: true,
    },
  ]);
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, "desktop");
});

test("fresh model choices survive a route remount and clearing the platform cache discards them", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } });
  const mount = () =>
    render(
      <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
        <ConversationListPage />
      </MemoryRouter>,
      client,
    );
  const first = mount();
  expect(await screen.findByText("ark-model")).toBeTruthy();
  first.unmount();
  const next = mount();
  expect(screen.getByText("ark-model")).toBeTruthy();
  expect(mocks.providers).toHaveBeenCalledTimes(1);
  next.unmount();
  client.clear();
  mocks.providers.mockResolvedValueOnce([
    { id: "disabled", provider_kind: "chat", is_enabled: false, model: "disabled", is_default: true },
    { id: "vision", provider_kind: "image", is_enabled: true, model: "image" },
    { id: "new", provider_kind: "chat", is_enabled: true, model: "new-model" },
  ]);
  mount();
  expect(screen.queryByText("ark-model")).toBeNull();
  expect(await screen.findByText("new-model")).toBeTruthy();
  expect(mocks.providers).toHaveBeenCalledTimes(2);
});

test("leaving the last model picker aborts its request and a late response cannot replace fresh choices", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const old = Promise.withResolvers<unknown[]>();
  mocks.providers.mockReturnValueOnce(old.promise);
  const mount = () =>
    render(
      <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
        <ConversationListPage />
      </MemoryRouter>,
      client,
    );
  const first = mount();
  expect(mocks.providers).toHaveBeenCalledOnce();
  const signal = mocks.providers.mock.calls[0]?.[0].signal as AbortSignal;
  expect(signal.aborted).toBe(false);
  first.unmount();
  expect(signal.aborted).toBe(true);
  mount();
  expect(await screen.findByText("ark-model")).toBeTruthy();
  await act(async () => {
    old.resolve([{ id: "old", provider_kind: "chat", is_enabled: true, model: "old-model" }]);
    await old.promise;
  });
  expect(screen.queryByText("old-model")).toBeNull();
  expect(screen.getByText("ark-model")).toBeTruthy();
  expect(mocks.providers).toHaveBeenCalledTimes(2);
});

test("a failed model request can be retried without losing the new conversation", async () => {
  mocks.providers.mockRejectedValueOnce(new Error("unavailable"));
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  const editor = screen.getByTestId("new-composer");
  fireEvent.click(await screen.findByRole("button", { name: "重新加载模型" }));
  expect(await screen.findByText("ark-model")).toBeTruthy();
  expect(screen.getByTestId("new-composer")).toBe(editor);
  expect(mocks.create).not.toHaveBeenCalled();
});

test("new conversation renders the shared cloud composer and submits its request shape", async () => {
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  expect(screen.queryByRole("combobox", { name: "执行位置" })).toBeNull();
  expect(screen.getByTestId("max-files").textContent).toBe("8");
  expect(await screen.findByText("ark-model")).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "授权策略" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "选择插件" })).toBeNull();
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith(
      "/platform/chat/conversations/cloud",
      expect.objectContaining({
        state: expect.objectContaining({
          externalRequest: expect.objectContaining({ parts: [{ type: "text", text: "hello" }] }),
        }),
      }),
    ),
  );
  expect(mocks.create).toHaveBeenCalledWith({
    request_id: expect.any(String),
    provider_id: "cloud-model",
    reasoning_effort: "medium",
    authorization_mode: "ask-for-approval",
  });
});

test("the full access warning follows the chosen execution location before a session exists", async () => {
  mocks.desktop = true;
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByText("切换到此计算机"));
  fireEvent.click(screen.getByRole("combobox", { name: "授权策略" }));
  const full = await screen.findByRole("option", { name: /^完全访问权限/ });
  fireEvent.pointerDown(full);
  fireEvent.click(full);
  const dialog = await screen.findByRole("alertdialog", { name: "允许助手完全访问这台电脑？" });
  expect(dialog.textContent).toContain("项目之外");
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(mocks.local).not.toHaveBeenCalled();
  expect(mocks.create).not.toHaveBeenCalled();
});

test.each([
  ["云端", "此计算机", "允许助手完全访问云端环境？", "允许助手完全访问这台电脑？"],
  ["此计算机", "云端", "允许助手完全访问这台电脑？", "允许助手完全访问云端环境？"],
])(
  "a new conversation cannot carry a full-access confirmation from %s to %s",
  async (from, to, firstWarning, secondWarning) => {
    mocks.desktop = true;
    render(
      <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
        <ConversationListPage />
      </MemoryRouter>,
    );
    await screen.findByText("ark-model");
    const policy = () => screen.getByRole("combobox", { name: "授权策略" });
    const selectFullAccess = async (warning: string) => {
      fireEvent.click(policy());
      const full = await screen.findByRole("option", { name: /^完全访问权限/ });
      fireEvent.pointerDown(full);
      fireEvent.click(full);
      await screen.findByRole("alertdialog", { name: warning });
    };
    fireEvent.click(screen.getByText(`切换到${from}`));
    await selectFullAccess(firstWarning);
    fireEvent.click(await screen.findByRole("button", { name: "开启完全访问" }));
    await waitFor(() => expect(policy().textContent).toContain("完全访问"));
    fireEvent.click(screen.getByText(`切换到${to}`));
    expect(policy().textContent).toContain("请求批准");
    await selectFullAccess(secondWarning);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByText(`切换到${from}`));
    expect(policy().textContent).toContain("完全访问");
    fireEvent.click(screen.getByText(`切换到${to}`));
    expect(policy().textContent).toContain("请求批准");
    fireEvent.click(screen.getByText("发送测试"));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledOnce());
    if (to === "此计算机") {
      expect(mocks.local).toHaveBeenCalledWith("/projects/comer", "cloud-model", "medium", "ask-for-approval", []);
      expect(mocks.create).not.toHaveBeenCalled();
    } else {
      expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ authorization_mode: "ask-for-approval" }));
      expect(mocks.local).not.toHaveBeenCalled();
    }
  },
);

test("Desktop starts in the selected project after switching to this computer", async () => {
  mocks.desktop = true;
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByText("切换到此计算机"));
  expect(screen.getByRole("combobox", { name: "执行位置" }).textContent).toContain("此计算机");
  await waitFor(() => expect(screen.getByRole("button", { name: "选择项目" }).textContent).toContain("comer"));
  expect(screen.queryByRole("button", { name: "选择插件" })).toBeNull();
  expect(screen.getByRole("heading").textContent).toContain("你想让我们在 comer 中构建什么？");
  expect(await screen.findByText("ark-model")).toBeTruthy();
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() =>
    expect(mocks.local).toHaveBeenCalledWith("/projects/comer", "cloud-model", "medium", "ask-for-approval", []),
  );
  expect(mocks.send).toHaveBeenCalledWith("local", [{ type: "text", text: "hello" }], expect.any(String));
  expect(mocks.navigate).toHaveBeenCalledWith("/platform/chat/local/local");
  expect(mocks.create).not.toHaveBeenCalled();
});

test("Desktop discards only a pending local draft when its first message is rejected", async () => {
  mocks.desktop = true;
  mocks.send.mockRejectedValue(new Error("本地运行时不可用"));
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  await screen.findByText("ark-model");
  fireEvent.click(screen.getByText("切换到此计算机"));
  await waitFor(() => expect(screen.getByRole("button", { name: "选择项目" }).textContent).toContain("comer"));
  fireEvent.click(screen.getByText("发送测试"));

  await waitFor(() => expect(mocks.discardEmpty).toHaveBeenCalledWith("local"));
  expect(screen.getByRole("alert").textContent).toContain("本地运行时不可用");
  expect(mocks.navigate).not.toHaveBeenCalled();
});

test("Desktop defaults to cloud even when local execution is available", async () => {
  mocks.desktop = true;
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  await screen.findByText("ark-model");
  expect(screen.getByRole("combobox", { name: "执行位置" }).textContent).toContain("云端");
  expect(screen.getByRole("heading").textContent).toContain("云端");
  fireEvent.click(screen.getByText("发送测试"));

  await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
  expect(mocks.local).not.toHaveBeenCalled();
  expect(mocks.navigate).toHaveBeenCalledWith(
    "/platform/chat/conversations/cloud",
    expect.objectContaining({ state: expect.objectContaining({ externalRequest: expect.any(Object) }) }),
  );
});

test("Desktop falls back to cloud when native local execution is unavailable", async () => {
  mocks.desktop = true;
  mocks.info.mockResolvedValue({ platform: "linux", localAvailable: false, origin: "app://platform" });
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );

  await waitFor(() => expect(screen.getByRole("combobox", { name: "执行位置" }).textContent).toContain("云端"));
  await screen.findByText("ark-model");
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
  expect(mocks.local).not.toHaveBeenCalled();
});

test("new conversation uploads attachments before handing the first message to the session", async () => {
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  await screen.findByText("ark-model");
  fireEvent.click(screen.getByText("发送附件测试"));
  await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith(
      "/platform/chat/conversations/cloud",
      expect.objectContaining({
        state: expect.objectContaining({
          externalRequest: expect.objectContaining({
            parts: expect.arrayContaining([
              {
                type: "file",
                filename: "brief.md",
                mediaType: "text/markdown",
                url: "/api/chat-server/conversations/cloud/files/upload/content",
              },
              { type: "text", text: "请阅读并处理我附加的文件。" },
            ]),
          }),
        }),
      }),
    ),
  );
});

test("retry after an attachment upload fails reuses the same cloud conversation", async () => {
  mocks.upload.mockRejectedValueOnce(new Error("upload interrupted"));
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  await screen.findByText("ark-model");
  fireEvent.click(screen.getByText("发送附件测试"));
  await screen.findByText("upload interrupted");
  expect(mocks.navigate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("发送附件测试"));
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledOnce());
  expect(mocks.create).toHaveBeenCalledTimes(2);
  expect(mocks.create.mock.calls[0]).toEqual(mocks.create.mock.calls[1]);
});

test("new conversation keeps the editor enabled while creation is pending", async () => {
  let finishCreate!: (value: { id: string }) => void;
  mocks.create.mockReturnValue(
    new Promise((resolve) => {
      finishCreate = resolve;
    }),
  );
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  await screen.findByText("ark-model");
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
  expect(screen.getByTestId("new-composer").dataset).toMatchObject({ disabled: "false", loading: "true" });
  finishCreate({ id: "cloud" });
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
});

test("repeated submit while creating cannot create duplicate conversations", async () => {
  let resolve: (value: { id: string }) => void = () => {};
  mocks.create.mockReturnValue(
    new Promise<{ id: string }>((done) => {
      resolve = done;
    }),
  );
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText("ark-model")).toBeTruthy();
  fireEvent.click(screen.getByText("发送测试"));
  fireEvent.click(screen.getByText("发送测试"));
  expect(mocks.create).toHaveBeenCalledTimes(1);
  resolve({ id: "cloud" });
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
});

test("an explicit local URL cannot submit to cloud when the desktop host is unavailable", async () => {
  mocks.desktop = true;
  mocks.info.mockRejectedValueOnce(new Error("连接本机失败"));
  render(
    <MemoryRouter initialEntries={["/platform/chat/conversations?location=local"]}>
      <ConversationListPage />
    </MemoryRouter>,
  );
  expect((await screen.findByRole("alert")).textContent).toContain("连接本机失败");
  expect(screen.getByRole("combobox", { name: "执行位置" }).textContent).toContain("此计算机");
  fireEvent.click(screen.getByText("发送测试"));
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.local).not.toHaveBeenCalled();
});
