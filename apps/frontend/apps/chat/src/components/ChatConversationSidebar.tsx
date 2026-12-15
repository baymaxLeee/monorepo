import { useChatStore } from "@repo/ai-elements/conversation/store/useChatStore";
import {
  Button,
  Sidebar,
  SidebarContent,
  SidebarGroupLabel,
  SidebarHeader,
  Skeleton,
  useSidebar,
} from "@repo/design-system";
import { getDesktopBridge, type LocalSessionSummary } from "@repo/shared/desktop";
import { CloudIcon, PanelLeftCloseIcon, SquarePenIcon } from "lucide-react";
import { memo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { useConversationHistory } from "../hooks/useConversationHistory";
import { useLocalHistory } from "../hooks/useLocalHistory";
import { ChatConversationActions } from "./ChatConversationActions";
import { ChatScrollPane } from "./ChatScrollPane";
import { ConversationHistoryList } from "./ConversationHistoryList";
import { LocalProjectHistory } from "./LocalProjectHistory";

const HISTORY_PAGE_SIZE = 40;

export const ChatConversationSidebar = memo(function ChatConversationSidebar() {
  const { isMobile, open, setOpen, setOpenMobile } = useSidebar();
  const { pathname, search } = useLocation();
  const isLocal =
    pathname.startsWith("/platform/chat/local/") ||
    (pathname === "/platform/chat/conversations" && new URLSearchParams(search).get("location") === "local");
  const desktop = getDesktopBridge();
  const history = useConversationHistory();
  const navigate = useNavigate();
  const [visible, setVisible] = useState(HISTORY_PAGE_SIZE);
  const openTrace = useChatStore((s) => s.openTracePanel);
  const closeMobile = () => setOpenMobile(false);
  const local = useLocalHistory(desktop);
  const localItem = (sessionSnapshot: LocalSessionSummary) => {
    const href = `/platform/chat/local/${sessionSnapshot.id}`;
    return {
      key: href,
      href,
      title: sessionSnapshot.title,
      active: history.pathname === href,
      workspace: sessionSnapshot.workspace,
      updatedAt: sessionSnapshot.updatedAt,
      actions: (
        <ChatConversationActions
          conversation={sessionSnapshot}
          nativeConfirmation
          onDelete={local.remove}
          onExport={local.download}
        />
      ),
    };
  };
  const localItems = local.sessions.map(localItem);
  const cloudItems = (history.conversations ?? []).map((item) => {
    const href = `/platform/chat/conversations/${item.id}`;
    return {
      key: href,
      href,
      title: item.title,
      ariaLabel: `${item.title}，云端会话`,
      active: history.pathname === href,
      updatedAt: item.updated_at,
      marker: {
        label: "云端会话",
        content: <CloudIcon className="size-4" aria-hidden="true" />,
      },
      actions: (
        <ChatConversationActions
          conversation={item}
          onDelete={history.remove}
          onExport={history.download}
          onOpenTrace={openTrace}
        />
      ),
    };
  });
  const recent = desktop
    ? [...localItems, ...cloudItems].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    : cloudItems;
  const loading = history.loading || local.loading;
  const failed = history.error || local.error || local.projectError;
  return (
    <Sidebar
      collapsible={isMobile ? "offcanvas" : "none"}
      className="w-full border-0 bg-sidebar"
      aria-label="会话记录"
      inert={!isMobile && !open}
    >
      <SidebarHeader className="flex-row items-center justify-between px-3 py-3">
        <Link
          to="/platform/chat"
          className="flex min-w-0 items-center gap-2 rounded-lg px-1 py-1 type-panel-title"
          onClick={closeMobile}
        >
          对话
        </Link>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="收起会话记录"
          onClick={() => (isMobile ? closeMobile() : setOpen(false))}
        >
          <PanelLeftCloseIcon />
        </Button>
      </SidebarHeader>
      <Button
        variant="ghost"
        className="mx-2 justify-start gap-2 rounded-lg px-2.5 font-medium"
        onClick={() => {
          void navigate(isLocal ? "/platform/chat/conversations?location=local" : "/platform/chat/conversations");
          closeMobile();
        }}
      >
        <SquarePenIcon />
        新建会话
      </Button>
      <ChatScrollPane viewportSelector='[data-slot="sidebar-content"]'>
        <SidebarContent className="scrollbar-none px-2 py-4">
          {desktop ? (
            <LocalProjectHistory
              projects={local.projects}
              initialWorkspace={localItems.find((row) => row.active)?.workspace ?? local.projects[0]}
              bridge={desktop}
              toItem={localItem}
              error={local.projectError}
              retry={local.retryProjects}
              onSelect={closeMobile}
            />
          ) : null}
          <SidebarGroupLabel
            className={
              desktop
                ? "mb-0.5 h-8 px-2 type-caption text-muted-foreground"
                : "mt-2 px-2 type-caption text-muted-foreground"
            }
          >
            最近
          </SidebarGroupLabel>
          {local.error ? (
            <div role="alert" className="p-2 text-sm text-muted-foreground">
              {local.error}
              <Button variant="link" onClick={() => void local.retry()}>
                重试
              </Button>
            </div>
          ) : null}
          {history.error ? (
            <div role="alert" className="p-2 text-sm text-muted-foreground">
              {history.error}
              <Button variant="link" onClick={() => void history.load()}>
                重试
              </Button>
            </div>
          ) : null}
          {recent.length === 0 && loading ? (
            <Skeleton className="mx-1 h-24 rounded-lg" />
          ) : recent.length === 0 ? (
            failed ? null : (
              <p className="p-2 text-xs text-muted-foreground">暂无会话</p>
            )
          ) : (
            <ConversationHistoryList
              label="会话列表"
              onSelect={closeMobile}
              items={recent.slice(0, visible)}
              onLoadMore={
                recent.length > visible || local.hasMore || history.hasMore
                  ? async () => {
                      const next = visible + HISTORY_PAGE_SIZE;
                      await Promise.all([
                        history.hasMore && (history.conversations?.length ?? 0) < next && history.loadMore(),
                        desktop && local.hasMore && local.sessions.length < next && local.loadMore(),
                      ]);
                      setVisible(next);
                    }
                  : undefined
              }
            />
          )}
        </SidebarContent>
      </ChatScrollPane>
    </Sidebar>
  );
});
