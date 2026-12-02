import { getConversationAgentTrace, listActiveMemories, listMemoryCandidates } from "@repo/api/chat";
import { queryOptions } from "@tanstack/react-query";

export const chatQueryKeys = {
  all: ["chat"] as const,
  memory: ["chat", "memory"] as const,
  memoryCandidates: ["chat", "memory", "candidates"] as const,
  activeMemories: ["chat", "memory", "active"] as const,
  traces: ["chat", "traces"] as const,
  trace: (conversationId: string, runId: string, refreshKey: number) =>
    ["chat", "traces", conversationId, runId, refreshKey] as const,
};

export const chatQueries = {
  memoryCandidates: () =>
    queryOptions({
      queryKey: chatQueryKeys.memoryCandidates,
      queryFn: ({ signal }) => listMemoryCandidates({ signal, skipErrorNotify: true }),
    }),
  activeMemories: () =>
    queryOptions({
      queryKey: chatQueryKeys.activeMemories,
      queryFn: ({ signal }) => listActiveMemories({ signal, skipErrorNotify: true }),
    }),
  trace: (conversationId: string, runId: string, refreshKey: number) =>
    queryOptions({
      queryKey: chatQueryKeys.trace(conversationId, runId, refreshKey),
      queryFn: ({ signal }) => getConversationAgentTrace(conversationId, runId, { signal, skipErrorNotify: true }),
      staleTime: Number.POSITIVE_INFINITY,
    }),
};
