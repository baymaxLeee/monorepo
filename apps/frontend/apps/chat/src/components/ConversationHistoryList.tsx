import { Button, SidebarMenu, SidebarMenuItem, buttonVariants } from "@repo/design-system";
import { cn } from "@repo/shared";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

export interface ConversationHistoryItem {
  key: string;
  href: string;
  title: string;
  active: boolean;
  ariaLabel?: string;
  marker?: { label: string; content: ReactNode };
  actions?: ReactNode;
}

export function ConversationHistoryList({
  label,
  items,
  onSelect,
  onLoadMore,
  loadMoreLabel = "显示更早的会话",
}: {
  label: string;
  items: readonly ConversationHistoryItem[];
  onSelect: () => void;
  onLoadMore?: () => void;
  loadMoreLabel?: string;
}) {
  return (
    <SidebarMenu aria-label={label}>
      {items.map((item) => (
        <SidebarMenuItem key={item.key}>
          <Link
            to={item.href}
            title={item.title}
            aria-label={item.ariaLabel}
            aria-current={item.active ? "page" : undefined}
            onClick={onSelect}
            className={cn(
              buttonVariants({ variant: item.active ? "secondary" : "ghost" }),
              "w-full min-w-0 justify-start gap-2 rounded-lg type-body font-normal",
              "h-11 px-2 text-sidebar-foreground hover:bg-sidebar-accent md:h-8",
              item.actions && "pr-9",
            )}
          >
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
          </Link>
          {item.marker ? (
            <span
              title={item.marker.label}
              className="pointer-events-none absolute right-0 top-0.5 flex size-7 items-center justify-center text-muted-foreground transition-opacity group-hover/menu-item:opacity-0 group-focus-within/menu-item:opacity-0"
            >
              {item.marker.content}
            </span>
          ) : null}
          {item.actions}
        </SidebarMenuItem>
      ))}
      {onLoadMore ? (
        <SidebarMenuItem>
          <Button variant="ghost" className="w-full justify-start px-2 text-muted-foreground" onClick={onLoadMore}>
            {loadMoreLabel}
          </Button>
        </SidebarMenuItem>
      ) : null}
    </SidebarMenu>
  );
}
