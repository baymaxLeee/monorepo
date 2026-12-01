import { Button } from "@repo/design-system";
import type { DesktopBridge, LocalThreadSummary, ThreadListQuery } from "@repo/runtime/desktop";
import { ChevronDownIcon, FolderClosedIcon, FolderOpenIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useCursorList } from "../hooks/useCursorList";
import { ConversationHistoryList, type ConversationHistoryItem } from "./ConversationHistoryList";

export interface ProjectHistoryItem extends ConversationHistoryItem {
  workspace: string;
  updatedAt: string;
}

const PROJECT_PAGE_SIZE = 40;
type ProjectProps = {
  bridge: DesktopBridge;
  toItem: (thread: LocalThreadSummary) => ProjectHistoryItem;
  onSelect: () => void;
};

function ProjectGroup({
  workspace,
  bridge,
  initiallyExpanded,
  toItem,
  onSelect,
}: ProjectProps & { workspace: string; initiallyExpanded: boolean }) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const read = useCallback(
    async (cursor: ThreadListQuery["cursor"] | null, signal: AbortSignal) => {
      signal.throwIfAborted();
      const page = await bridge.listThreads({ workspace, ...(cursor && { cursor }) });
      signal.throwIfAborted();
      return { items: page.items, next: page.nextCursor };
    },
    [bridge, workspace],
  );
  const queryKey = useMemo(() => ["local-project-threads", workspace] as const, [workspace]);
  const { items, hasMore, loadMore, mutate, error, retry } = useCursorList(queryKey, read, expanded);
  useEffect(() => {
    if (!expanded) return;
    return bridge.subscribe((event) => {
      if (event.type === "thread" && event.thread.workspace === workspace) {
        const { id, workspace, title, updatedAt } = event.thread;
        mutate((rows) => [{ id, workspace, title, updatedAt }, ...(rows ?? []).filter((t) => t.id !== id)]);
      }
    });
  }, [expanded, bridge, workspace, mutate]);
  const name = workspace.split(/[\\/]/).filter(Boolean).at(-1) || workspace;
  const Folder = expanded ? FolderOpenIcon : FolderClosedIcon;
  return (
    <section aria-label={`项目 ${name}`}>
      <Button
        variant="ghost"
        className="h-[1.9375rem] w-full justify-start gap-2 border-0 px-2 text-sm font-normal text-sidebar-foreground/80 aria-expanded:bg-transparent aria-expanded:text-sidebar-foreground/80 aria-expanded:hover:bg-sidebar-accent"
        title={workspace}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Folder strokeWidth={1.6} className="size-4 shrink-0" aria-hidden="true" />
        <span className="truncate">{name}</span>
      </Button>
      {expanded && (
        <div className="mb-2 pl-6">
          {error && (
            <div role="alert">
              {error}
              <Button variant="link" onClick={retry}>
                重试
              </Button>
            </div>
          )}
          <ConversationHistoryList
            label={`${name} 的本地会话`}
            onSelect={onSelect}
            items={(items ?? []).map(toItem)}
            loadMoreLabel="展开显示"
            onLoadMore={hasMore ? loadMore : undefined}
          />
        </div>
      )}
    </section>
  );
}

export function LocalProjectHistory({
  projects,
  initialWorkspace,
  bridge,
  toItem,
  error,
  retry,
  onSelect,
}: ProjectProps & { projects: string[]; initialWorkspace?: string; error: string | null; retry: () => void }) {
  const [open, setOpen] = useState(true);
  const [limit, setLimit] = useState(PROJECT_PAGE_SIZE);
  if (!projects.length && !error) return null;
  return (
    <div className="mb-5">
      <Button
        variant="ghost"
        size="sm"
        className="group mb-0.5 h-8 w-full justify-start gap-1 border-0 px-2 type-caption text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground aria-expanded:hover:bg-sidebar-accent"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        项目{" "}
        <ChevronDownIcon
          className={`size-3 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 ${open ? "" : "-rotate-90"}`}
          aria-hidden="true"
        />
      </Button>
      <div hidden={!open}>
        {error && (
          <div role="alert" className="px-2 text-sm text-muted-foreground">
            {error}
            <Button variant="link" onClick={retry}>
              重试
            </Button>
          </div>
        )}
        {projects.slice(0, limit).map((workspace) => (
          <ProjectGroup
            key={workspace}
            workspace={workspace}
            bridge={bridge}
            toItem={toItem}
            initiallyExpanded={workspace === initialWorkspace}
            onSelect={onSelect}
          />
        ))}
        {projects.length > limit && (
          <Button variant="ghost" onClick={() => setLimit((n) => n + PROJECT_PAGE_SIZE)}>
            显示更多项目
          </Button>
        )}
      </div>
    </div>
  );
}
