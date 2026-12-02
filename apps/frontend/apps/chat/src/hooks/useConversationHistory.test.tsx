import { useChatStore } from "@repo/ai-elements/conversation/store/useChatStore";
import { type Conversation } from "@repo/api/chat";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

import { useConversationHistory } from "./useConversationHistory";

const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), remove: vi.fn(), detail: vi.fn() }));
vi.mock("@repo/api/chat", () => ({
  listConversations: api.list,
  createConversation: api.create,
  deleteConversation: api.remove,
  getConversation: api.detail,
}));
vi.mock("@repo/ai-elements/conversation/lib/download-conversation", () => ({
  downloadConversationMarkdown: vi.fn(),
}));

const item = (id: string) => ({ id, title: id }) as Conversation;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <MemoryRouter>{children}</MemoryRouter>
  </QueryClientProvider>
);
beforeEach(() => {
  queryClient.clear();
  useChatStore.setState({ conversationSummaryUpdate: null });
  api.list.mockResolvedValue({ items: [], next_cursor: null });
  api.remove.mockResolvedValue(undefined);
});

test("a summary update has one projection path for title and recency", async () => {
  api.list.mockResolvedValueOnce({ items: [item("other"), item("source")], next_cursor: null });
  const view = renderHook(useConversationHistory, { wrapper });
  await waitFor(() => expect(view.result.current.conversations?.map((row) => row.id)).toEqual(["other", "source"]));
  expect(api.list).toHaveBeenCalledWith({}, { signal: expect.any(AbortSignal), skipErrorNotify: true });
  act(() =>
    useChatStore.getState().applyConversationSummary("source", {
      title: "renamed",
      updatedAt: "2026-12-01T12:00:00Z",
    }),
  );
  await waitFor(() => expect(view.result.current.conversations?.map((row) => row.id)).toEqual(["source", "other"]));
  expect(view.result.current.conversations?.[0]).toMatchObject({
    title: "renamed",
    updated_at: "2026-12-01T12:00:00Z",
  });
});

test("a newly published branch refreshes history on navigation", async () => {
  api.list
    .mockResolvedValueOnce({ items: [item("source")], next_cursor: null })
    .mockResolvedValueOnce({ items: [item("branch"), item("source")], next_cursor: null });
  const view = renderHook(() => ({ history: useConversationHistory(), navigate: useNavigate() }), { wrapper });
  await waitFor(() => expect(view.result.current.history.conversations?.[0]?.id).toBe("source"));
  act(() =>
    view.result.current.navigate("/platform/chat/conversations/branch", {
      state: { refreshConversationHistory: true },
    }),
  );
  await waitFor(() =>
    expect(view.result.current.history.conversations?.map((row) => row.id)).toEqual(["branch", "source"]),
  );
});

test("a stale initial list cannot erase a conversation created while loading", async () => {
  let resolve!: (page: { items: Conversation[]; next_cursor: null }) => void;
  api.list.mockReturnValue(
    new Promise<{ items: Conversation[]; next_cursor: null }>((done) => {
      resolve = done;
    }),
  );
  api.create.mockResolvedValue(item("new"));
  const view = renderHook(useConversationHistory, { wrapper });
  await act(async () => {
    await view.result.current.create();
  });
  expect(view.result.current.conversations?.map((row) => row.id)).toEqual(["new"]);
  await act(async () => {
    resolve({ items: [item("older")], next_cursor: null });
  });
  await waitFor(() => expect(view.result.current.conversations?.map((row) => row.id)).toEqual(["new", "older"]));
});

test("failed creation can be retried and duplicate pending creation is ignored", async () => {
  let reject!: (error: Error) => void;
  api.create
    .mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    )
    .mockResolvedValueOnce(item("retry"));
  const view = renderHook(useConversationHistory, { wrapper });
  await waitFor(() => expect(view.result.current.conversations).toEqual([]));
  let first: Promise<void>;
  act(() => {
    first = view.result.current.create();
  });
  await act(async () => {
    await view.result.current.create();
  });
  expect(api.create).toHaveBeenCalledOnce();
  await act(async () => {
    reject(new Error("offline"));
    await expect(first!).rejects.toThrow("offline");
  });
  expect(view.result.current.creating).toBe(false);
  await act(async () => {
    await view.result.current.create();
  });
  expect(view.result.current.conversations?.[0].id).toBe("retry");
});

test("deletion failure keeps the row and loading errors have a retry path", async () => {
  api.list
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ items: [item("saved")], next_cursor: null });
  const view = renderHook(useConversationHistory, { wrapper });
  await waitFor(() => expect(view.result.current.error).toBe("offline"));
  await act(async () => {
    await view.result.current.load();
  });
  await waitFor(() => expect(view.result.current.conversations?.[0]?.id).toBe("saved"));
  api.remove.mockRejectedValueOnce(new Error("denied"));
  await act(async () => {
    await expect(view.result.current.remove("saved")).rejects.toThrow("denied");
  });
  expect(view.result.current.conversations?.[0].id).toBe("saved");
});

test("older conversation pages use the server cursor and retain the first page on failure", async () => {
  api.list
    .mockResolvedValueOnce({ items: [item("new")], next_cursor: "anchor" })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ items: [item("old")], next_cursor: null });
  const view = renderHook(useConversationHistory, { wrapper });
  await waitFor(() => expect(view.result.current.hasMore).toBe(true));
  await act(() => view.result.current.loadMore());
  expect(view.result.current.conversations?.map((row) => row.id)).toEqual(["new"]);
  await act(() => view.result.current.load());
  expect(api.list.mock.calls.at(-1)?.[0]).toEqual({ cursor: "anchor" });
  await waitFor(() => expect(view.result.current.conversations?.map((row) => row.id)).toEqual(["new", "old"]));
  await waitFor(() => expect(view.result.current.hasMore).toBe(false));
});
