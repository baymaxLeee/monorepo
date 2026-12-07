import { Aside, buttonVariants, Layout, Main, Input } from "@repo/design-system";
import { cn } from "@repo/shared";
import {
  AppWindowIcon,
  BrainCircuitIcon,
  BlocksIcon,
  Building2Icon,
  ComponentIcon,
  GitBranchIcon,
  LayoutDashboardIcon,
  LibraryBigIcon,
  GaugeIcon,
  type LucideIcon,
  RadarIcon,
  SearchIcon,
  ShieldCheckIcon,
  SparklesIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { useState } from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";

import { useAdminIdentity } from "../../identity";

type AdminMenuItem = {
  title: string;
  href: string;
  icon: LucideIcon;
};

const personalMenus: AdminMenuItem[] = [
  { title: "个人资料", href: "/platform/admin/profile", icon: UserIcon },
  {
    title: "仪表盘",
    href: "/platform/admin/dashboard",
    icon: LayoutDashboardIcon,
  },
];

const baseAdminMenus: AdminMenuItem[] = [
  { title: "创作项目", href: "/platform/admin/canvas-management", icon: SparklesIcon },
  { title: "创作设置", href: "/platform/admin/canvas", icon: SparklesIcon },
  { title: "技能", href: "/platform/admin/skills", icon: SparklesIcon },
  { title: "插件", href: "/platform/admin/plugins", icon: BlocksIcon },
  {
    title: "模型",
    href: "/platform/admin/providers",
    icon: BrainCircuitIcon,
  },
  {
    title: "知识库",
    href: "/platform/admin/knowledge",
    icon: LibraryBigIcon,
  },
];

const utilityMenus: AdminMenuItem[] = [
  {
    title: "可观测运维",
    href: "/platform/admin/observability",
    icon: RadarIcon,
  },
  {
    title: "Trace 查询",
    href: "/platform/admin/traces",
    icon: GitBranchIcon,
  },
  { title: "组件演示", href: "/platform/admin/demo", icon: ComponentIcon },
];

function MenuList({ items, label }: { items: AdminMenuItem[]; label: string }) {
  const location = useLocation();

  return (
    <nav className="grid gap-0.5" aria-label={label}>
      <p className="px-2 pb-1 type-caption text-muted-foreground">{label}</p>
      {items.map((item) => {
        const Icon = item.icon;
        const active = location.pathname === item.href || location.pathname.startsWith(`${item.href}/`);

        return (
          <Link
            key={item.href}
            to={item.href}
            aria-current={active ? "page" : undefined}
            title={item.title}
            className={cn(
              buttonVariants({ variant: active ? "secondary" : "ghost" }),
              "h-8 w-full justify-start gap-2 px-2 type-body font-normal pointer-coarse:h-11",
            )}
          >
            <Icon aria-hidden="true" className="size-4" />
            {item.title}
          </Link>
        );
      })}
    </nav>
  );
}

export function AdminLayout() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [query, setQuery] = useState("");
  const { isSuperAdmin, canViewMembers } = useAdminIdentity();
  const adminMenus = [...baseAdminMenus];
  if (isSuperAdmin) {
    const modelIndex = adminMenus.findIndex((item) => item.href === "/platform/admin/providers");
    adminMenus.splice(modelIndex + 1, 0, {
      title: "额度配置",
      href: "/platform/admin/quotas",
      icon: GaugeIcon,
    });
  }

  const governanceMenus: AdminMenuItem[] = [];
  if (isSuperAdmin) {
    governanceMenus.push({
      title: "应用入口",
      href: "/platform/admin/apps",
      icon: AppWindowIcon,
    });
    governanceMenus.push({
      title: "工作空间",
      href: "/platform/admin/workspaces",
      icon: Building2Icon,
    });
  }
  if (canViewMembers) {
    governanceMenus.push({
      title: "成员",
      href: "/platform/admin/members",
      icon: UsersIcon,
    });
  }
  if (isSuperAdmin) {
    governanceMenus.push({
      title: "平台角色",
      href: "/platform/admin/platform-roles",
      icon: ShieldCheckIcon,
    });
  }

  const groups = [
    { label: "个人", items: personalMenus },
    { label: "管理配置", items: adminMenus },
    { label: "工作空间与权限", items: governanceMenus },
    { label: "开发", items: utilityMenus },
  ];
  const keyword = query.trim().toLowerCase();
  const visibleGroups = groups
    .map(({ label, items }) => ({
      label,
      items: items.filter((item) => (label + item.title).toLowerCase().includes(keyword)),
    }))
    .filter(({ items }) => items.length);
  const currentMenu = groups
    .flatMap(({ items }) => items)
    .find((item) => pathname === item.href || pathname.startsWith(item.href + "/"));
  return (
    <Layout className="h-full min-h-0 flex-col overflow-hidden bg-sidebar md:flex-row">
      <select
        aria-label="设置导航"
        value={currentMenu?.href ?? ""}
        onChange={(event) => void navigate(event.target.value)}
        className="m-2 min-h-11 rounded-lg border bg-background px-3 text-base md:hidden"
      >
        {groups
          .filter(({ items }) => items.length)
          .map(({ label, items }) => (
            <optgroup key={label} label={label}>
              {items.map(({ href, title }) => (
                <option key={href} value={href}>
                  {title}
                </option>
              ))}
            </optgroup>
          ))}
      </select>
      <Aside className="hidden md:flex shrink-0 gap-4 overflow-y-auto border-0 p-2 md:w-60 md:px-3 md:py-5">
        <p className="px-2 type-section-title">设置</p>
        <label className="relative block">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-label="搜索设置"
            placeholder="搜索设置"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="rounded-full pl-9"
          />
        </label>
        {visibleGroups.map(({ label, items }) => (
          <MenuList key={label} items={items} label={label} />
        ))}
        {!visibleGroups.length && (
          <p role="status" className="px-2 text-sm text-muted-foreground">
            没有匹配的设置
          </p>
        )}
      </Aside>
      <Main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <Outlet />
      </Main>
    </Layout>
  );
}
