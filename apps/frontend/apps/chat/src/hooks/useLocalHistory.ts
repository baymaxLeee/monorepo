import { downloadConversationMarkdown } from "@repo/ai-elements/conversation/lib/download-conversation";
import { getErrorMessage } from "@repo/shared";
import type { DesktopBridge, SessionListQuery } from "@repo/shared/desktop";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { localProjectsKey, localSessionQueries, useDesktopInfo, useLocalProjects } from "./localHistoryQueries";
import { mutateCursorListQueries, useCursorList } from "./useCursorList";
type Cursor = NonNullable<SessionListQuery["cursor"]>;

export function useLocalHistory(bridge: DesktopBridge | null) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const currentPath = useRef(pathname);
  currentPath.current = pathname;
  const info = useDesktopInfo(bridge);
  const enabled = !!bridge && info.data?.localAvailable === true;
  const projects = useLocalProjects(enabled ? bridge : null);
  const read = useCallback(
    async (cursor: Cursor | null, signal: AbortSignal) => {
      signal.throwIfAborted();
      const page = await bridge!.listSessions(cursor ? { cursor } : {});
      signal.throwIfAborted();
      return { items: page.items, next: page.nextCursor };
    },
    [bridge],
  );
  const page = useCursorList(localSessionQueries.list, read, enabled);
  const { mutate } = page;
  useEffect(() => {
    if (!bridge || !enabled) return;
    return bridge.subscribe((event) => {
      if (event.type === "session-removed" && currentPath.current === `/platform/chat/local/${event.sessionId}`) {
        void navigate("/platform/chat/conversations?location=local");
      }
      if (event.type === "runtime-ready" || event.type === "session-removed") {
        void client.invalidateQueries({ queryKey: localProjectsKey });
        void client.resetQueries({ queryKey: localSessionQueries.root });
      }
      if (event.type === "session-updated") {
        const { id, workspace, title, updatedAt } = event.sessionSnapshot;
        const summary = { id, workspace, title, updatedAt };
        mutate((rows) => [summary, ...(rows ?? []).filter((sessionSnapshot) => sessionSnapshot.id !== id)]);
        void mutateCursorListQueries(client, localSessionQueries.project(workspace), (rows) => [
          summary,
          ...rows.filter((sessionSnapshot) => sessionSnapshot.id !== id),
        ]);
        client.setQueryData<string[]>(localProjectsKey, (names = []) =>
          names[0] === workspace ? names : [workspace, ...names.filter((name) => name !== workspace)],
        );
      }
    });
  }, [bridge, client, enabled, mutate, navigate]);
  async function remove(id: string) {
    if (!bridge) throw new Error("本地会话不可用");
    if (!(await bridge.removeSession(id))) return;
    await mutateCursorListQueries(client, localSessionQueries.root, (rows) =>
      rows.filter((sessionSnapshot) => sessionSnapshot.id !== id),
    );
    if (currentPath.current === `/platform/chat/local/${id}`)
      void navigate("/platform/chat/conversations?location=local");
    await client.invalidateQueries({ queryKey: localProjectsKey });
  }
  async function download(id: string) {
    if (!bridge) throw new Error("本地会话不可用");
    let sessionSnapshot = await bridge.getSession(id);
    const title = sessionSnapshot.title.replace(/[\\/:*?"<>|]/g, "-").trim();
    const pages = [sessionSnapshot.messages];
    while (sessionSnapshot.historyCursor) {
      sessionSnapshot = await bridge.getSession(id, sessionSnapshot.historyCursor);
      pages.push(sessionSnapshot.messages);
    }
    downloadConversationMarkdown(pages.reverse().flat(), `${title || "conversation"}.md`);
  }
  return {
    sessions: page.items ?? [],
    projects: projects.data ?? [],
    remove,
    download,
    hasMore: page.hasMore,
    loadMore: page.loadMore,
    loading: !!bridge && (info.isPending || (enabled && page.loading)),
    projectError: projects.error ? getErrorMessage(projects.error) : null,
    retryProjects: projects.refetch,
    error: info.error ? getErrorMessage(info.error) : page.error,
    retry: info.error ? info.refetch : page.retry,
  };
}
