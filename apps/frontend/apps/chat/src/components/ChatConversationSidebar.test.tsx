import { SidebarProvider } from "@repo/design-system";
import { desktopBridgeVersion } from "@repo/shared/desktop";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ChatConversationSidebar } from "./ChatConversationSidebar";

const listConversations = vi.hoisted(() => vi.fn());
vi.mock("@repo/api/chat", () => ({ listConversations }));

let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  listConversations.mockResolvedValue({
    items: [{ id: "0", title: "云端", updated_at: "2026-01-02T00:00:00Z" }],
    next_cursor: null,
  });
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

function CurrentRoute() {
  const { pathname, search } = useLocation();
  return <output data-testid="route">{pathname + search}</output>;
}

function renderSidebar(path = "/platform/chat/local/0") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={queryClient}>
        <SidebarProvider>
          <ChatConversationSidebar />
          <CurrentRoute />
        </SidebarProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

test("desktop groups local conversations by project above recent history", async () => {
  const listeners = new Set<(event: { type: "session-updated"; sessionSnapshot: (typeof sessions)[number] }) => void>();
  const sessions = Array.from({ length: 7 }, (_, i) => ({
    id: String(i),
    title: `会话 ${i}`,
    updatedAt: i === 0 ? "2026-01-03T00:00:00Z" : "2026-01-01T00:00:00Z",
    workspace: i < 6 ? "/projects/comer" : "/projects/magico",
  }));
  const subscribe = vi.fn(
    (listener: (event: { type: "session-updated"; sessionSnapshot: (typeof sessions)[number] }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  );
  vi.stubGlobal("desktop", {
    version: desktopBridgeVersion,
    info: async () => ({ localAvailable: true }),
    listProjects: async () => ["/projects/comer", "/projects/magico"],
    listSessions: async ({ workspace, cursor }: { workspace?: string; cursor?: unknown } = {}) => ({
      items: workspace
        ? sessions.filter((t) => t.workspace === workspace).slice(cursor ? 5 : 0, cursor ? 10 : 5)
        : sessions,
      nextCursor: workspace && !cursor ? { updatedAt: sessions[4]!.updatedAt, id: "4" } : null,
    }),
    subscribe,
  });
  renderSidebar();
  const project = await screen.findByRole("button", { name: "comer" });
  await screen.findAllByRole("link", { name: "会话 0" });
  const recent = within(screen.getByRole("list", { name: "会话列表" }));
  expect(
    recent
      .getAllByRole("link")
      .slice(0, 2)
      .map((link) => link.textContent),
  ).toEqual(["会话 0", "云端"]);
  const cloudConversation = recent.getByRole("link", { name: "云端，云端会话" });
  const cloudConversationItem = cloudConversation.closest("li");
  const localConversationItem = recent.getByRole("link", { name: "会话 0" }).closest("li");
  expect(cloudConversation.getAttribute("aria-current")).toBeNull();
  expect(cloudConversationItem).not.toBeNull();
  expect(localConversationItem).not.toBeNull();
  const cloudMarker = within(cloudConversationItem!).getByTitle("云端会话");
  expect(cloudMarker.querySelector("svg")?.getAttribute("stroke-width")).toBe("2");
  expect(cloudMarker.className).toContain("group-hover/menu-item:opacity-0");
  expect(within(cloudConversationItem!).getByRole("button", { name: "云端 更多操作" }).className).toContain(
    "group-hover/menu-item:opacity-100",
  );
  expect(within(localConversationItem!).queryByTitle("云端会话")).toBeNull();
  const group = within(screen.getByRole("region", { name: "项目 comer" }));
  expect(group.getByRole("button", { name: "会话 0 更多操作" })).toBeTruthy();
  expect(group.getByRole("link", { name: "会话 0" }).getAttribute("aria-current")).toBe("page");
  expect(subscribe).toHaveBeenCalledTimes(1);
  act(() => {
    for (const listener of listeners)
      listener({
        type: "session-updated",
        sessionSnapshot: {
          id: "8",
          title: "会话 8",
          updatedAt: "2026-01-04T00:00:00Z",
          workspace: "/projects/comer",
        },
      });
  });
  await waitFor(() => expect(screen.getAllByRole("link", { name: "会话 8" })).toHaveLength(2));
  expect(screen.getByRole("button", { name: "magico" }).getAttribute("aria-expanded")).toBe("false");
  expect(group.queryByText("会话 6")).toBeNull();
  expect(group.queryByText("会话 5")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "展开显示" }));
  expect((await group.findByRole("link", { name: "会话 5" })).getAttribute("href")).toBe("/platform/chat/local/5");
  expect(project.querySelector(".lucide-chevron-down")).toBeTruthy();
  fireEvent.click(project);
  expect(project.querySelector(".lucide-chevron-right")).toBeTruthy();
  expect(group.queryByText("会话 0")).toBeNull();
  expect(screen.getByRole("button", { name: "magico" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "项目" }));
  expect(screen.queryByRole("button", { name: "magico" })).toBeNull();
  expect(screen.getByText("最近")).toBeTruthy();
});

test("web renders recent history without the desktop projects section", async () => {
  renderSidebar("/platform/chat/conversations");
  expect(screen.getByText("最近")).toBeTruthy();
  expect(screen.queryByText("项目")).toBeNull();
  expect(await screen.findByRole("link", { name: "云端，云端会话" })).toBeTruthy();
});

test.each([false, true])(
  "native deletion updates both views only after confirmation (confirmed=%s)",
  async (confirmed) => {
    const sessionSnapshot = { id: "0", title: "本地测试", workspace: "/project", updatedAt: "2026-01-03T00:00:00Z" };
    const retained = { id: "1", title: "保留会话", workspace: "/project", updatedAt: "2026-01-02T00:00:00Z" };
    let sessions = [sessionSnapshot, retained];
    const removeSession = vi.fn(async () => {
      if (confirmed) sessions = [retained];
      return confirmed;
    });
    const listSessions = vi.fn(async () => ({ items: sessions, nextCursor: null }));
    vi.stubGlobal("desktop", {
      version: desktopBridgeVersion,
      info: async () => ({ localAvailable: true }),
      listProjects: async () => [...new Set(sessions.map((t) => t.workspace))],
      listSessions,
      removeSession,
      subscribe: () => () => {},
    });
    renderSidebar();
    const region = await screen.findByRole("region", { name: "项目 project" });
    fireEvent.click(await within(region).findByRole("button", { name: "本地测试 更多操作" }));
    expect(await screen.findByRole("menuitem", { name: "导出 Markdown" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "执行轨迹" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }));
    await waitFor(() => expect(screen.queryAllByRole("link", { name: "本地测试" })).toHaveLength(confirmed ? 0 : 2));
    expect(removeSession).toHaveBeenCalledExactlyOnceWith("0");
    expect(screen.queryAllByRole("link", { name: "本地测试" })).toHaveLength(confirmed ? 0 : 2);
    await waitFor(() => expect(screen.getAllByRole("link", { name: "保留会话" })).toHaveLength(2));
    expect(await screen.findByRole("link", { name: "云端，云端会话" })).toBeTruthy();
  },
);

const localSession = { id: "0", title: "本地历史", workspace: "/project", updatedAt: "2026-01-03T00:00:00Z" };

function desktopHistory() {
  const bridge = {
    version: desktopBridgeVersion,
    info: vi.fn(async () => ({ localAvailable: true })),
    listProjects: vi.fn(async (): Promise<string[]> => []),
    listSessions: vi.fn(async () => ({ items: [localSession], nextCursor: null })),
    subscribe: vi.fn(() => () => {}),
  };
  vi.stubGlobal("desktop", bridge);
  return bridge;
}

test.each([
  "/platform/chat/conversations",
  "/platform/chat/conversations?location=local",
  "/platform/chat/conversations/0",
])("Desktop shows both histories at %s even when the two IDs match", async (path) => {
  const desktop = desktopHistory();
  renderSidebar(path);
  const recent = within(await screen.findByRole("list", { name: "会话列表" }));
  const local = await recent.findByRole("link", { name: "本地历史" });
  const cloud = await recent.findByRole("link", { name: "云端，云端会话" });
  expect(local.getAttribute("href")).toBe("/platform/chat/local/0");
  expect(cloud.getAttribute("href")).toBe("/platform/chat/conversations/0");
  expect(recent.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["本地历史", "云端"]);
  expect(desktop.listSessions).toHaveBeenCalledExactlyOnceWith({});
  expect(listConversations).toHaveBeenCalledOnce();
});

test("an empty cloud page does not flash an empty state while local history is pending", async () => {
  const recent = Promise.withResolvers<{ items: (typeof localSession)[]; nextCursor: null }>();
  const desktop = desktopHistory();
  desktop.listSessions.mockReturnValueOnce(recent.promise);
  listConversations.mockResolvedValueOnce({ items: [], next_cursor: null });
  renderSidebar("/platform/chat/conversations");
  await waitFor(() => expect(desktop.listSessions).toHaveBeenCalledOnce());
  expect(screen.queryByText("暂无会话")).toBeNull();
  recent.resolve({ items: [localSession], nextCursor: null });
  expect(await screen.findByRole("link", { name: "本地历史" })).toBeTruthy();
});

test("local history appears before a slow cloud response and survives a cloud failure", async () => {
  const cloud = Promise.withResolvers<never>();
  listConversations.mockReturnValueOnce(cloud.promise);
  const desktop = desktopHistory();
  renderSidebar("/platform/chat/conversations");
  expect(await screen.findByRole("link", { name: "本地历史" })).toBeTruthy();
  cloud.reject(new Error("云端不可用"));
  expect(await screen.findByText("云端不可用")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("link", { name: "云端，云端会话" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "本地历史" })).toBeTruthy();
  expect(desktop.listSessions).toHaveBeenCalledOnce();
});

test("cloud history survives a local failure and retry", async () => {
  const desktop = desktopHistory();
  desktop.listSessions.mockRejectedValueOnce(new Error("本机不可用"));
  renderSidebar("/platform/chat/conversations");
  expect(await screen.findByRole("link", { name: "云端，云端会话" })).toBeTruthy();
  expect(await screen.findByText("本机不可用")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("link", { name: "本地历史" })).toBeTruthy();
  expect(listConversations).toHaveBeenCalledOnce();
});

test("a host without local execution finishes loading an empty cloud page", async () => {
  const desktop = desktopHistory();
  desktop.info.mockResolvedValueOnce({ localAvailable: false });
  listConversations.mockResolvedValueOnce({ items: [], next_cursor: null });
  renderSidebar("/platform/chat/conversations");
  expect(await screen.findByText("暂无会话")).toBeTruthy();
  expect(desktop.listProjects).not.toHaveBeenCalled();
  expect(desktop.listSessions).not.toHaveBeenCalled();
  expect(desktop.subscribe).not.toHaveBeenCalled();
});

test("a failed capability check retries only the local source", async () => {
  const desktop = desktopHistory();
  desktop.info.mockRejectedValueOnce(new Error("本机无法连接"));
  renderSidebar("/platform/chat/conversations");
  expect(await screen.findByText("本机无法连接")).toBeTruthy();
  expect(await screen.findByRole("link", { name: "云端，云端会话" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("link", { name: "本地历史" })).toBeTruthy();
  expect(desktop.info).toHaveBeenCalledTimes(2);
  expect(listConversations).toHaveBeenCalledOnce();
});

test.each([
  ["/platform/chat/conversations/?location=local", true],
  ["/platform/chat/CONVERSATIONS?location=local", true],
  ["/platform/chat/conversations?location=local", true],
  ["/platform/chat/LOCAL/42/", true],
  ["/platform/chat/conversations/42?location=local", false],
  ["/platform/chat/conversations/", false],
] as const)("new conversation preserves its host from %s", async (path, local) => {
  desktopHistory();
  renderSidebar(path);
  await screen.findByRole("link", { name: "本地历史" });
  fireEvent.click(screen.getByRole("button", { name: "新建会话" }));
  expect(screen.getByTestId("route").textContent).toBe(
    "/platform/chat/conversations" + (local ? "?location=local" : ""),
  );
});
