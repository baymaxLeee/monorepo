import { downloadConversationMarkdown } from "@repo/ai-elements/conversation/lib/download-conversation";
import { useChatStore } from "@repo/ai-elements/conversation/store/useChatStore";
import {
  type ConversationSummary,
  createConversation,
  deleteConversation,
  getConversation,
  getConversationHistory,
  listConversations,
} from "@repo/api/chat";
import { randomId } from "@repo/shared";
import type { UIMessage } from "ai";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { useCursorList } from "./useCursorList";

const CLOUD_CONVERSATIONS_QUERY = ["cloud-conversations"] as const;

async function read(cursor: string | null, signal: AbortSignal) {
  const page = await listConversations(cursor ? { cursor } : {}, { signal, skipErrorNotify: true });
  const update = useChatStore.getState().conversationSummaryUpdate;
  return {
    items: update ? applyConversationSummary(page.items, update) : page.items,
    next: page.next_cursor,
  };
}

function applyConversationSummary(
  items: ConversationSummary[],
  update: { id: string; title?: string; updatedAt?: string },
) {
  const match = items.find((item) => item.id === update.id);
  if (!match) return items;
  const projected = {
    ...match,
    ...(update.title ? { title: update.title } : {}),
    ...(update.updatedAt ? { updated_at: update.updatedAt } : {}),
  };
  if (!update.updatedAt) return items.map((item) => (item.id === update.id ? projected : item));
  return [projected, ...items.filter((item) => item.id !== update.id)];
}

export function useConversationHistory() {
  const navigate = useNavigate();
  const { pathname, state: navigationState } = useLocation();
  const {
    items: conversations,
    setItems: setConversations,
    mutate,
    error,
    refresh,
    loadMore,
    hasMore,
    retry: load,
    loading,
  } = useCursorList<ConversationSummary, string>(CLOUD_CONVERSATIONS_QUERY, read);
  const [creating, setCreating] = useState(false);
  const mounted = useRef(false);
  const creatingRef = useRef(false);
  const appliedSummarySequence = useRef(0);
  const currentPath = useRef(pathname);
  useEffect(() => {
    currentPath.current = pathname;
  }, [pathname]);
  const summaryUpdate = useChatStore((s) => s.conversationSummaryUpdate);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (navigationState?.refreshConversationHistory) void refresh();
  }, [refresh, navigationState]);
  useEffect(() => {
    if (!summaryUpdate || summaryUpdate.seq <= appliedSummarySequence.current) return;
    appliedSummarySequence.current = summaryUpdate.seq;
    if (conversations?.some((item) => item.id === summaryUpdate.id)) {
      setConversations((list) => (list ? applyConversationSummary(list, summaryUpdate) : list));
      return;
    }
    void refresh();
  }, [conversations, refresh, setConversations, summaryUpdate]);

  const create = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    try {
      const item = await createConversation({ request_id: randomId() });
      if (!mounted.current) return;
      mutate((list) => [item, ...(list ?? []).filter((row) => row.id !== item.id)]);
      navigate(`/platform/chat/conversations/${item.id}`);
    } finally {
      creatingRef.current = false;
      if (mounted.current) setCreating(false);
    }
  }, [navigate, mutate]);
  const remove = useCallback(
    async (id: string) => {
      await deleteConversation(id);
      if (!mounted.current) return;
      mutate((list) => list?.filter((item) => item.id !== id) ?? null);
      if (currentPath.current === `/platform/chat/conversations/${id}`) navigate("/platform/chat/conversations");
    },
    [navigate, mutate],
  );
  const download = useCallback(async (id: string) => {
    const detail = await getConversation(id);
    const pages = [detail.messages];
    let cursor = detail.history_cursor;
    while (cursor) {
      const page = await getConversationHistory(id, { cursor });
      pages.push(page.messages);
      cursor = page.history_cursor;
    }
    const messages: UIMessage[] = pages
      .reverse()
      .flat()
      .map((message) => ({
        id: message.id,
        role: message.role,
        parts: Array.isArray(message.content.parts) ? (message.content.parts as UIMessage["parts"]) : [],
      }));
    const title = detail.title.replace(/[\\/:*?"<>|]/g, "-").trim();
    downloadConversationMarkdown(messages, `${title || "conversation"}.md`);
  }, []);
  return { conversations, error, creating, load, create, remove, download, pathname, hasMore, loadMore, loading };
}
