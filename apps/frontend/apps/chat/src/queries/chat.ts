import { getConversationAgentTrace, listMemoryDocuments } from "@repo/api/chat";
import { queryOptions } from "@tanstack/react-query";

export const chatQueryKeys = {
  all: ["chat"] as const,
  memory: ["chat", "memory"] as const,
  traces: ["chat", "traces"] as const,
  trace: (conversationId: string, runId: string, refreshKey: number) =>
    ["chat", "traces", conversationId, runId, refreshKey] as const,
};

export const chatQueries = {
  memory: () =>
    queryOptions({
      queryKey: chatQueryKeys.memory,
      queryFn: ({ signal }) => listMemoryDocuments({ signal, skipErrorNotify: true }),
    }),
  trace: (conversationId: string, runId: string, refreshKey: number) =>
    queryOptions({
      queryKey: chatQueryKeys.trace(conversationId, runId, refreshKey),
      queryFn: ({ signal }) => getConversationAgentTrace(conversationId, runId, { signal, skipErrorNotify: true }),
      staleTime: Number.POSITIVE_INFINITY,
    }),
};
