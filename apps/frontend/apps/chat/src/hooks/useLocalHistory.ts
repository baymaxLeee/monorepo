import { downloadConversationMarkdown } from "@repo/ai-elements/conversation/lib/download-conversation";
import { getErrorMessage } from "@repo/shared";
import type { DesktopBridge, SessionListQuery } from "@repo/shared/desktop";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { localSessionQueries } from "./localHistoryQueries";
import { mutateCursorListQueries, useCursorList } from "./useCursorList";
type Cursor = NonNullable<SessionListQuery["cursor"]>;

export function useLocalHistory(bridge: DesktopBridge | null) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const currentPath = useRef(pathname);
  currentPath.current = pathname;
  const [projects, setProjects] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const read = useCallback(
    async (cursor: Cursor | null, signal: AbortSignal) => {
      signal.throwIfAborted();
      const page = await bridge!.listSessions(cursor ? { cursor } : {});
      signal.throwIfAborted();
      return { items: page.items, next: page.nextCursor };
    },
    [bridge],
  );
  const page = useCursorList(localSessionQueries.list, read, enabled && !!bridge);
  const { mutate } = page;
  useEffect(() => {
    let live = true;
    if (!bridge) return;
    const load = async () => {
      try {
        if (!(await bridge.info()).localAvailable || !live) return;
        setEnabled(true);
        const names = await bridge.listProjects();
        if (live) {
          setProjects(names);
          setProjectError(null);
        }
      } catch (cause) {
        if (live) setProjectError(getErrorMessage(cause));
      }
    };
    void load();
    const off = bridge.subscribe((event) => {
      if (event.type === "session-removed" && currentPath.current === `/platform/chat/local/${event.sessionId}`) {
        void navigate("/platform/chat/conversations");
      }
      if (event.type === "runtime-ready" || event.type === "session-removed") {
        void load();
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
        setProjects((names) =>
          names[0] === workspace ? names : [workspace, ...names.filter((name) => name !== workspace)],
        );
      }
    });
    return () => {
      live = false;
      off();
    };
  }, [bridge, client, mutate, navigate]);
  async function remove(id: string) {
    if (!bridge) throw new Error("本地会话不可用");
    if (!(await bridge.removeSession(id))) return;
    await mutateCursorListQueries(client, localSessionQueries.root, (rows) =>
      rows.filter((sessionSnapshot) => sessionSnapshot.id !== id),
    );
    if (currentPath.current === `/platform/chat/local/${id}`) void navigate("/platform/chat/conversations");
    try {
      setProjects(await bridge.listProjects());
      setProjectError(null);
    } catch (cause) {
      setProjectError(getErrorMessage(cause));
    }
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
    projects,
    remove,
    download,
    hasMore: page.hasMore,
    loadMore: page.loadMore,
    loading: page.loading,
    error: projectError ?? page.error,
    retry: () => {
      void bridge?.listProjects().then(
        (names) => {
          setProjects(names);
          setProjectError(null);
        },
        (cause: unknown) => setProjectError(getErrorMessage(cause)),
      );
      void client.resetQueries({ queryKey: localSessionQueries.root });
    },
  };
}
