import { SidebarProvider } from "@repo/design-system";
import type { DesktopBridge } from "@repo/runtime/desktop";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";

import { ChatConversationSidebar } from "./ChatConversationSidebar";

vi.mock("../hooks/useConversationHistory", () => ({
  useConversationHistory: () => ({
    conversations: [{ id: "0", title: "云端", updated_at: "2026-01-02T00:00:00Z" }],
    pathname: "/platform/chat/local/0",
  }),
}));

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const desktopBridgeVersion: DesktopBridge["version"] = 15;

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

function renderSidebar() {
  return render(
    <MemoryRouter initialEntries={["/platform/chat/local/0"]}>
      <QueryClientProvider client={queryClient}>
        <SidebarProvider>
          <ChatConversationSidebar />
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
    workspace: i < 6 ? "/projects/monorepo" : "/projects/magico",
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
    listProjects: async () => ["/projects/monorepo", "/projects/magico"],
    listSessions: async ({ workspace, cursor }: { workspace?: string; cursor?: unknown } = {}) => ({
      items: workspace
        ? sessions.filter((t) => t.workspace === workspace).slice(cursor ? 5 : 0, cursor ? 10 : 5)
        : sessions,
      nextCursor: workspace && !cursor ? { updatedAt: sessions[4]!.updatedAt, id: "4" } : null,
    }),
    subscribe,
  });
  renderSidebar();
  const project = await screen.findByRole("button", { name: "monorepo" });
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
  const group = within(screen.getByRole("region", { name: "项目 monorepo" }));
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
          workspace: "/projects/monorepo",
        },
      });
  });
  await waitFor(() => expect(screen.getAllByRole("link", { name: "会话 8" })).toHaveLength(2));
  expect(screen.getByRole("button", { name: "magico" }).getAttribute("aria-expanded")).toBe("false");
  expect(group.queryByText("会话 6")).toBeNull();
  expect(group.queryByText("会话 5")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "展开显示" }));
  expect((await group.findByRole("link", { name: "会话 5" })).getAttribute("href")).toBe("/platform/chat/local/5");
  fireEvent.click(project);
  expect(group.queryByText("会话 0")).toBeNull();
  expect(screen.getByRole("button", { name: "magico" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "项目" }));
  expect(screen.queryByRole("button", { name: "magico" })).toBeNull();
  expect(screen.getByText("最近")).toBeTruthy();
});

test("web renders recent history without the desktop projects section", () => {
  renderSidebar();
  expect(screen.getByText("最近")).toBeTruthy();
  expect(screen.queryByText("项目")).toBeNull();
  expect(screen.getByRole("link", { name: "云端，云端会话" })).toBeTruthy();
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
    expect(screen.getAllByRole("link", { name: "保留会话" })).toHaveLength(2);
    expect(screen.getByRole("link", { name: "云端，云端会话" })).toBeTruthy();
  },
);
