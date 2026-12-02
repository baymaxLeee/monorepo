import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";

import { chatQueries, chatQueryKeys } from "./chat";

const api = vi.hoisted(() => ({
  getTrace: vi.fn(async () => ({ id: "trace" })),
  listCandidates: vi.fn(async () => ({ candidates: [{ id: "candidate" }] })),
  listMemories: vi.fn(async () => ({ memories: [{ id: "memory" }] })),
}));

vi.mock("@repo/api/chat", () => ({
  getConversationAgentTrace: api.getTrace,
  listActiveMemories: api.listMemories,
  listMemoryCandidates: api.listCandidates,
}));

const clients: QueryClient[] = [];

function createClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  vi.clearAllMocks();
});

test("memory query options deduplicate reads and forward cancellation", async () => {
  const client = createClient();

  const [first, second, active] = await Promise.all([
    client.query(chatQueries.memoryCandidates()),
    client.query(chatQueries.memoryCandidates()),
    client.query(chatQueries.activeMemories()),
  ]);

  expect(second).toBe(first);
  expect(api.listCandidates).toHaveBeenCalledOnce();
  expect(api.listMemories).toHaveBeenCalledOnce();
  expect(api.listCandidates).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), skipErrorNotify: true });
  expect(client.getQueryData(chatQueryKeys.memoryCandidates)).toBe(first);
  expect(client.getQueryData(chatQueryKeys.activeMemories)).toBe(active);
});

test("trace revisions are isolated while identical observers share one request", async () => {
  const client = createClient();

  const [first, duplicate, refreshed] = await Promise.all([
    client.query(chatQueries.trace("conversation", "run", 1)),
    client.query(chatQueries.trace("conversation", "run", 1)),
    client.query(chatQueries.trace("conversation", "run", 2)),
  ]);

  expect(duplicate).toBe(first);
  expect(api.getTrace).toHaveBeenCalledTimes(2);
  expect(api.getTrace).toHaveBeenNthCalledWith(1, "conversation", "run", {
    signal: expect.any(AbortSignal),
    skipErrorNotify: true,
  });
  expect(client.getQueryData(chatQueryKeys.trace("conversation", "run", 1))).toBe(first);
  expect(client.getQueryData(chatQueryKeys.trace("conversation", "run", 2))).toBe(refreshed);
});
