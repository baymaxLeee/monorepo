import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import { MemoryPanel } from "./MemoryPanel";

const api = vi.hoisted(() => ({
  approve: vi.fn(),
  deleteMemory: vi.fn(),
  listCandidates: vi.fn(),
  listMemories: vi.fn(),
  reject: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@repo/ai-elements/message-response", () => ({
  MessageResponse: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@repo/api/chat", () => ({
  approveMemoryCandidate: api.approve,
  deleteMemory: api.deleteMemory,
  listActiveMemories: api.listMemories,
  listMemoryCandidates: api.listCandidates,
  rejectMemoryCandidate: api.reject,
  updateMemoryCandidate: api.update,
}));

const candidate = {
  category: "preference" as const,
  content: "默认使用中文回答",
  createdAt: "2026-12-02T00:00:00Z",
  id: "candidate-1",
  reason: null,
  supersedesId: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  api.listCandidates.mockResolvedValue({ candidates: [candidate] });
  api.listMemories.mockResolvedValue({ memories: [] });
});

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryPanel open />
    </QueryClientProvider>,
  );
}

test("a failed rejection keeps the server projection and a successful retry invalidates it", async () => {
  api.reject.mockRejectedValueOnce(new Error("reject failed"));
  renderPanel();

  expect(await screen.findByText(candidate.content)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "忽略" }));
  await waitFor(() => expect(api.reject).toHaveBeenCalledOnce());
  expect(screen.getByText(candidate.content)).toBeTruthy();
  expect(api.listCandidates).toHaveBeenCalledOnce();

  api.reject.mockResolvedValueOnce({ rejected: true });
  api.listCandidates.mockResolvedValue({ candidates: [] });
  await waitFor(() => expect((screen.getByRole("button", { name: "忽略" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "忽略" }));

  await waitFor(() => expect(screen.queryByText(candidate.content)).toBeNull());
  expect(api.listCandidates).toHaveBeenCalledTimes(2);
});

test("editing renders the mutation response directly from the query cache", async () => {
  const updated = { ...candidate, content: "默认使用简体中文回答" };
  api.update.mockResolvedValue({ candidate: updated });
  renderPanel();

  expect(await screen.findByText(candidate.content)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  fireEvent.change(screen.getByRole("textbox", { name: "记忆内容" }), { target: { value: updated.content } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(await screen.findByText(updated.content)).toBeTruthy();
  expect(api.update).toHaveBeenCalledWith(candidate.id, {
    category: candidate.category,
    content: updated.content,
  });
  expect(api.listCandidates).toHaveBeenCalledOnce();
});
