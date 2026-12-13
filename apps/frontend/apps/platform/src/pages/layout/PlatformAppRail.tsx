import { buttonVariants, Tooltip, TooltipContent, TooltipTrigger } from "@repo/design-system";
import { cn } from "@repo/shared";
import { usePlatformStore } from "@repo/shared/platform";
import { BoxesIcon, BrushIcon, Grid2X2Icon, MessageCircleIcon, SettingsIcon, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";

import { canAccessApp } from "../../router/access";
import { type App, loadApps } from "../../router/app-registry";
import { PlatformQuotaMenu } from "./PlatformQuotaMenu";
import { PlatformUserMenu } from "./PlatformUserMenu";
import { ThemeToggle } from "./ThemeToggle";

const appIcons: Record<string, LucideIcon> = {
  admin: SettingsIcon,
  canvas: BrushIcon,
  chat: MessageCircleIcon,
};

function appSlug(app: App) {
  return app.base_path.replace(/^\/platform\//, "").split("/")[0] ?? app.remote_name;
}

export function PlatformAppRail() {
  const { pathname } = useLocation();
  const user = usePlatformStore((state) => state.user);
  const [apps, setApps] = useState<App[]>([]);

  useEffect(() => {
    let active = true;
    void loadApps()
      .then((registered) => {
        if (active) setApps(registered);
      })
      .catch(() => {
        if (active) setApps([]);
      });
    return () => {
      active = false;
    };
  }, []);

  const accessibleApps = user
    ? apps.filter((app) => canAccessApp(user, app)).sort((left, right) => left.sort_order - right.sort_order)
    : [];

  return (
    <aside
      aria-label="应用切换"
      className="flex w-12 shrink-0 flex-col items-center gap-2 border-r border-sidebar-border bg-sidebar py-2 md:w-13"
    >
      <Link
        to="/platform/chat"
        aria-label="Monorepo 首页"
        className="flex size-9 pointer-coarse:size-11 items-center justify-center rounded-xl text-sidebar-foreground hover:bg-sidebar-accent"
      >
        <BoxesIcon className="size-4.5" aria-hidden="true" />
      </Link>
      <nav aria-label="应用" className="flex flex-col gap-1">
        {accessibleApps.map((app) => {
          const slug = appSlug(app);
          const Icon = appIcons[slug] ?? Grid2X2Icon;
          const active = pathname === app.base_path || pathname.startsWith(`${app.base_path.replace(/\/+$/, "")}/`);
          return (
            <Tooltip key={app.id}>
              <TooltipTrigger
                render={
                  <Link
                    to={app.base_path}
                    aria-label={app.title}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      buttonVariants({ variant: "ghost", size: "icon" }),
                      "size-9 pointer-coarse:size-11 rounded-lg text-muted-foreground",
                      active && "bg-sidebar-accent text-sidebar-accent-foreground hover:bg-sidebar-accent",
                    )}
                  />
                }
              >
                <Icon className="size-4.5" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent side="right">{app.title}</TooltipContent>
            </Tooltip>
          );
        })}
      </nav>
      <div className="mt-auto flex flex-col items-center gap-1">
        <PlatformQuotaMenu />
        <ThemeToggle />
        <PlatformUserMenu />
      </div>
    </aside>
  );
}
