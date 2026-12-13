import { Avatar, AvatarFallback, AvatarImage, Page, PageTitle } from "@repo/design-system";
import { usePlatformStore } from "@repo/shared/platform";

export function ProfilePage() {
  const user = usePlatformStore((state) => state.user);
  if (!user) return null;

  return (
    <Page className="items-center px-5 py-8 md:px-10 md:py-16">
      <article className="w-full max-w-3xl">
        <header className="mb-10 flex items-center justify-between gap-4">
          <PageTitle>个人资料</PageTitle>
          <Avatar className="size-12">
            <AvatarImage src={user.avatarUrl} alt="" />
            <AvatarFallback>{user.displayName.trim().slice(0, 1).toUpperCase() || "U"}</AvatarFallback>
          </Avatar>
        </header>
        <h2 className="mb-3 type-label">账号详情</h2>
        <dl className="divide-y border-t">
          {[
            ["显示名称", user.displayName],
            ["账号", user.account],
            ["邮箱", user.email],
            ["时区", user.timezone],
          ].map(([label, value]) => (
            <div key={label} className="grid gap-1 py-4 sm:grid-cols-[1fr_2fr] sm:items-baseline">
              <dt className="type-label">{label}</dt>
              <dd className="min-w-0 break-words type-body text-muted-foreground sm:text-right">{value || "未设置"}</dd>
            </div>
          ))}
        </dl>
      </article>
    </Page>
  );
}
