import { getUserTokenQuota, setUserTokenQuota, type UserTokenQuota } from "@repo/api/ai-gateway";
import { listPlatformUsers, type PlatformUser } from "@repo/api/iam";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Page,
  PageActions,
  PageDescription,
  PageHeader,
  PageHeaderContent,
  PageTitle,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useAdminIdentity } from "../../identity";

function formatTokens(value: number) {
  return new Intl.NumberFormat("zh-CN").format(value);
}

function formatPeriod(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "short", day: "numeric" }).format(new Date(value));
}

function QuotaSummary({ quota }: { quota: UserTokenQuota }) {
  const rows = [
    ["月度额度", quota.limitTokens],
    ["已使用", quota.usedTokens],
    ["调用中预留", quota.reservedTokens],
    ["剩余额度", quota.remainingTokens],
  ] as const;
  return (
    <dl className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/30 p-3">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt className="type-caption text-muted-foreground">{label}</dt>
          <dd className="mt-1 font-mono text-sm tabular-nums">{formatTokens(value)} tokens</dd>
        </div>
      ))}
      <div className="col-span-2">
        <dt className="type-caption text-muted-foreground">当前周期</dt>
        <dd className="mt-1 text-sm">
          {formatPeriod(quota.periodStart)} – {formatPeriod(quota.periodEnd)}
        </dd>
      </div>
    </dl>
  );
}

function QuotaDialog({ user, onClose }: { user: PlatformUser; onClose: () => void }) {
  const queryClient = useQueryClient();
  const quotaKey = ["admin", "user-token-quota", user.id] as const;
  const quotaQuery = useQuery({
    queryKey: quotaKey,
    queryFn: ({ signal }) => getUserTokenQuota(user.id, { signal, skipErrorNotify: true }),
  });
  const [limit, setLimit] = useState("");
  useEffect(() => {
    if (quotaQuery.data) setLimit(String(quotaQuery.data.limitTokens));
  }, [quotaQuery.data]);
  const parsedLimit = Number(limit);
  const validLimit = Number.isSafeInteger(parsedLimit) && parsedLimit >= 0;
  const update = useMutation({
    mutationFn: () => setUserTokenQuota(user.id, { limitTokens: parsedLimit }, { skipErrorNotify: true }),
    onSuccess: async (quota) => {
      queryClient.setQueryData(quotaKey, quota);
      toast.add({ type: "success", title: "用户额度已更新" });
      await queryClient.invalidateQueries({ queryKey: quotaKey });
    },
    onError: (error) => toast.add({ type: "error", title: getErrorMessage(error, "额度更新失败") }),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>配置用户额度</DialogTitle>
          <DialogDescription>
            {user.displayName || user.account}（{user.account}）的平台级月度 AI token 额度。
          </DialogDescription>
        </DialogHeader>
        {quotaQuery.isLoading ? (
          <Skeleton className="h-36 w-full" />
        ) : quotaQuery.error ? (
          <Alert variant="destructive">
            <AlertTitle>额度读取失败</AlertTitle>
            <AlertDescription>{getErrorMessage(quotaQuery.error)}</AlertDescription>
          </Alert>
        ) : quotaQuery.data ? (
          <div className="space-y-4">
            <QuotaSummary quota={quotaQuery.data} />
            <Field>
              <FieldLabel htmlFor="user-token-limit">月度 token 上限</FieldLabel>
              <Input
                id="user-token-limit"
                type="number"
                min={0}
                step={1}
                value={limit}
                onChange={(event) => setLimit(event.target.value)}
                aria-invalid={limit !== "" && !validLimit}
              />
              <FieldDescription>设置为 0 会立即停止该用户新的模型 token 消费。</FieldDescription>
            </Field>
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!quotaQuery.data || !validLimit || update.isPending} onClick={() => update.mutate()}>
            {update.isPending ? "保存中…" : "保存额度"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function QuotasPage() {
  const { isSuperAdmin } = useAdminIdentity();
  const [selected, setSelected] = useState<PlatformUser | null>(null);
  const usersQuery = useQuery({
    queryKey: ["admin", "platform-users"],
    queryFn: ({ signal }) => listPlatformUsers({ signal, skipErrorNotify: true }),
    enabled: isSuperAdmin,
  });

  if (!isSuperAdmin) {
    return (
      <Page>
        <PageHeader>
          <PageHeaderContent>
            <PageTitle>额度配置</PageTitle>
            <PageDescription>管理平台用户共享的 AI token 月度额度。</PageDescription>
          </PageHeaderContent>
        </PageHeader>
        <Alert>
          <AlertTitle>无权访问</AlertTitle>
          <AlertDescription>只有平台 super_admin 可以查看和修改用户额度。</AlertDescription>
        </Alert>
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader>
        <PageHeaderContent>
          <PageTitle>额度配置</PageTitle>
          <PageDescription>查看并配置每位平台用户共享的月度 AI token 额度。</PageDescription>
        </PageHeaderContent>
        <PageActions>
          <Button variant="outline" disabled={usersQuery.isFetching} onClick={() => void usersQuery.refetch()}>
            刷新
          </Button>
        </PageActions>
      </PageHeader>
      {usersQuery.error ? (
        <Alert variant="destructive">
          <AlertTitle>用户目录加载失败</AlertTitle>
          <AlertDescription>{getErrorMessage(usersQuery.error)}</AlertDescription>
        </Alert>
      ) : null}
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>账号</TableHead>
              <TableHead>昵称</TableHead>
              <TableHead>邮箱</TableHead>
              <TableHead>注册时间</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {usersQuery.isLoading ? (
              <TableRow>
                <TableCell colSpan={5}>
                  <Skeleton className="h-10 w-full" />
                </TableCell>
              </TableRow>
            ) : usersQuery.data?.length ? (
              usersQuery.data.map((user) => (
                <TableRow key={user.id}>
                  <TableCell className="font-medium">{user.account}</TableCell>
                  <TableCell>{user.displayName || "—"}</TableCell>
                  <TableCell className="text-muted-foreground">{user.email}</TableCell>
                  <TableCell>{formatPeriod(user.createdAt)}</TableCell>
                  <TableCell className="text-right">
                    <Button variant="link" size="sm" onClick={() => setSelected(user)}>
                      查看 / 配置
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-muted-foreground">
                  暂无平台用户
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {selected ? <QuotaDialog user={selected} onClose={() => setSelected(null)} /> : null}
    </Page>
  );
}
