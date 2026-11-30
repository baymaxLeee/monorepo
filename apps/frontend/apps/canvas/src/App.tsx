import { buttonVariants, Main, Toaster, TooltipProvider } from "@repo/design-system";
import { cn } from "@repo/shared";
import { ClapperboardIcon, FolderKanbanIcon, LibraryBigIcon } from "lucide-react";
import { Link, Outlet, useLocation } from "react-router-dom";

import { ConfirmDialogHost } from "./components/common";

function CanvasMenu() {
  const { pathname } = useLocation();
  const projectId = pathname.match(/\/projects\/([^/]+)/)?.[1];
  const items = [
    {
      title: "项目",
      href: "/platform/canvas/projects",
      icon: FolderKanbanIcon,
      active: pathname === "/platform/canvas/projects",
    },
    ...(projectId
      ? [
          {
            title: "视频创作",
            href: `/platform/canvas/projects/${projectId}/canvases`,
            icon: ClapperboardIcon,
            active: pathname.includes("/canvases") || pathname.includes("/studio/"),
          },
          {
            title: "资产库",
            href: `/platform/canvas/projects/${projectId}/resources`,
            icon: LibraryBigIcon,
            active: pathname.includes("/resources"),
          },
        ]
      : []),
  ];
  return (
    <aside className="flex w-auto shrink-0 md:w-60 flex-col bg-sidebar p-2" aria-label="Canvas 菜单">
      <p className="hidden px-2 py-2 text-base font-semibold md:block">画布</p>
      <nav className="grid gap-1" aria-label="Canvas 导航">
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              to={item.href}
              aria-current={item.active ? "page" : undefined}
              title={item.title}
              className={cn(
                buttonVariants({ variant: item.active ? "secondary" : "ghost", size: "sm" }),
                "size-11 justify-center gap-2 md:h-8 md:w-full md:justify-start",
              )}
            >
              <Icon className="size-4" aria-hidden="true" />
              <span className="sr-only md:not-sr-only">{item.title}</span>
            </Link>
          );
        })}
      </nav>
    </aside>
  );
}

export function App() {
  return (
    <TooltipProvider>
      <div className="canvas-web flex h-full min-h-0 bg-sidebar">
        <CanvasMenu />
        <Main>
          <Outlet />
          <ConfirmDialogHost />
        </Main>
      </div>
      <Toaster />
    </TooltipProvider>
  );
}
