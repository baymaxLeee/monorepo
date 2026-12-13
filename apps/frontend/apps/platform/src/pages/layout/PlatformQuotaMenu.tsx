import { getUserTokenQuota } from "@repo/api/ai-gateway";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
  Progress,
} from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { usePlatformStore } from "@repo/shared/platform";
import { useQuery } from "@tanstack/react-query";
import { GaugeIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

function formatTokens(value: number) {
  return new Intl.NumberFormat("zh-CN").format(value);
}

function resetDate(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" }).format(new Date(value));
}

export function PlatformQuotaMenu() {
  const userId = usePlatformStore((state) => state.user?.id ?? null);
  const [open, setOpen] = useState(false);
  const quota = useQuery({
    queryKey: ["current-user-token-quota", userId],
    queryFn: ({ signal }) => getUserTokenQuota(userId!, { signal, skipErrorNotify: true }),
    enabled: Boolean(userId) && open,
    staleTime: 15_000,
  });
  if (!userId) return null;
  const percentLeft = quota.data?.limitTokens
    ? Math.max(0, Math.min(100, Math.round((quota.data.remainingTokens / quota.data.limitTokens) * 100)))
    : 0;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && quota.data) void quota.refetch();
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-9 rounded-lg pointer-coarse:size-11"
            aria-label={quota.data ? `AI 用量，本月剩余 ${percentLeft}%` : "AI 用量"}
          />
        }
      >
        <GaugeIcon className="size-4.5" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="right" align="end" sideOffset={8} className="w-80">
        <PopoverHeader>
          <PopoverTitle>AI token 用量</PopoverTitle>
          <PopoverDescription>平台内所有产品共享的个人月度额度</PopoverDescription>
        </PopoverHeader>
        {quota.error ? (
          <div className="mt-3 space-y-2">
            <p role="alert" className="text-sm text-destructive">
              {getErrorMessage(quota.error, "额度读取失败")}
            </p>
            <Button variant="outline" size="sm" onClick={() => void quota.refetch()}>
              重试
            </Button>
          </div>
        ) : quota.data ? (
          <div className="mt-4 space-y-3">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm font-medium">本月额度</span>
              <span className="font-mono text-sm tabular-nums">剩余 {percentLeft}%</span>
            </div>
            <Progress value={percentLeft} aria-label={`本月 AI token 剩余 ${percentLeft}%`} />
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <div>
                <dt className="text-muted-foreground">已使用</dt>
                <dd className="font-mono tabular-nums">{formatTokens(quota.data.usedTokens)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">剩余</dt>
                <dd className="font-mono tabular-nums">{formatTokens(quota.data.remainingTokens)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">调用中预留</dt>
                <dd className="font-mono tabular-nums">{formatTokens(quota.data.reservedTokens)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">月度上限</dt>
                <dd className="font-mono tabular-nums">{formatTokens(quota.data.limitTokens)}</dd>
              </div>
            </dl>
            <div className="flex items-center justify-between border-t pt-3 text-xs text-muted-foreground">
              <span>{resetDate(quota.data.periodEnd)}重置</span>
              <Button variant="ghost" size="sm" className="h-7 gap-1 px-2" onClick={() => void quota.refetch()}>
                <RefreshCwIcon className="size-3" aria-hidden="true" />
                刷新
              </Button>
            </div>
          </div>
        ) : (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            正在读取额度…
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
