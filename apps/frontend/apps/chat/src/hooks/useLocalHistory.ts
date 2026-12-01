import { downloadConversationMarkdown } from "@repo/ai-elements/conversation/lib/download-conversation";
import type { DesktopBridge, ThreadListQuery } from "@repo/runtime/desktop";
import { getErrorMessage } from "@repo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { localThreadQueries } from "./localHistoryQueries";
import { mutateCursorListQueries, useCursorList } from "./useCursorList";
type Cursor = NonNullable<ThreadListQuery["cursor"]>;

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
      const page = await bridge!.listThreads(cursor ? { cursor } : {});
      signal.throwIfAborted();
      return { items: page.items, next: page.nextCursor };
    },
    [bridge],
  );
  const page = useCursorList(localThreadQueries.list, read, enabled && !!bridge);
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
      if (event.type === "runtime-ready") {
        void load();
        void client.resetQueries({ queryKey: localThreadQueries.root });
      }
      if (event.type === "thread") {
        const { id, workspace, title, updatedAt } = event.thread;
        const summary = { id, workspace, title, updatedAt };
        mutate((rows) => [summary, ...(rows ?? []).filter((thread) => thread.id !== id)]);
        void mutateCursorListQueries(client, localThreadQueries.project(workspace), (rows) => [
          summary,
          ...rows.filter((thread) => thread.id !== id),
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
  }, [bridge, client, mutate]);
  async function remove(id: string) {
    if (!bridge) throw new Error("本地会话不可用");
    if (!(await bridge.removeThread(id))) return;
    await mutateCursorListQueries(client, localThreadQueries.root, (rows) => rows.filter((thread) => thread.id !== id));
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
    let thread = await bridge.getThread(id);
    const title = thread.title.replace(/[\\/:*?"<>|]/g, "-").trim();
    const pages = [thread.messages];
    while (thread.historyCursor) {
      thread = await bridge.getThread(id, thread.historyCursor);
      pages.push(thread.messages);
    }
    downloadConversationMarkdown(pages.reverse().flat(), `${title || "conversation"}.md`);
  }
  return {
    threads: page.items ?? [],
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
      void client.resetQueries({ queryKey: localThreadQueries.root });
    },
  };
}
