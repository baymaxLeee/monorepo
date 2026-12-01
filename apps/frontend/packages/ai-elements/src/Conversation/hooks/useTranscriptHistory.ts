import type { MessageBranchGroup } from "@repo/api/chat";
import { getErrorMessage } from "@repo/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";

import type { ChatUIMessage } from "../lib/chat-message";

export interface TranscriptPage {
  messages: ChatUIMessage[];
  branches: MessageBranchGroup[];
  historyCursor: string | null;
}
export function useTranscriptHistory(
  conversationId: string,
  cursor: string | null,
  read?: (cursor: string, signal: AbortSignal) => Promise<TranscriptPage>,
) {
  const boundary = `${conversationId}\u0000${cursor ?? ""}`;
  const [startedBoundary, setStartedBoundary] = useState<string | null>(null);
  const started = startedBoundary === boundary;
  const query = useInfiniteQuery({
    queryKey: ["conversation-history", conversationId, cursor],
    enabled: started && cursor !== null && read !== undefined,
    initialPageParam: cursor ?? "",
    queryFn: ({ pageParam, signal }) => {
      if (!read || !pageParam) throw new Error("会话历史游标不可用");
      return read(pageParam, signal);
    },
    getNextPageParam: (page) => page.historyCursor ?? undefined,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: false,
  });
  const loadOlder = useCallback(() => {
    if (!cursor || !read || query.isFetchingNextPage) return;
    if (!started) {
      setStartedBoundary(boundary);
      return;
    }
    if (query.isError) {
      void query.refetch();
      return;
    }
    if (query.hasNextPage) void query.fetchNextPage({ cancelRefetch: false });
  }, [boundary, cursor, query, read, started]);
  const pages = query.data?.pages;
  const projection = useMemo(() => {
    const chronological: TranscriptPage[] = pages ? [...pages].reverse() : [];
    return {
      messages: chronological.flatMap((page) => page.messages),
      branches: chronological.flatMap((page) => page.branches),
    };
  }, [pages]);
  return {
    ...projection,
    hasOlder: !started ? cursor !== null : Boolean(query.hasNextPage),
    loadingOlder: started && query.isFetching,
    error: query.error ? getErrorMessage(query.error, "读取更早的消息失败") : null,
    loadOlder,
  };
}
