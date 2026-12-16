import { Button } from "@repo/design-system";
import { cn } from "@repo/shared";
import { CircleAlertIcon } from "lucide-react";

import type { SessionIssue } from "../lib/runtime-status";

const issueLabels: Record<SessionIssue["kind"], string> = {
  cancel: "停止未确认",
  history: "消息同步失败",
  connection: "连接或生成中断",
  session: "本次生成失败",
  page: "等待原页面执行画布操作",
  local: "",
};

export function ChatSessionIssue({
  issue,
  onRecover,
  onRetry,
  onStop,
}: {
  issue: SessionIssue;
  onRecover?: () => Promise<void>;
  onRetry?: () => Promise<void>;
  onStop?: () => Promise<void>;
}) {
  const label = issueLabels[issue.kind];
  const recover =
    issue.kind === "cancel" ? onStop : issue.kind === "connection" || issue.kind === "history" ? onRecover : undefined;
  return (
    <div role="alert" className="@container mx-auto flex w-full max-w-3xl shrink-0 items-start gap-2 px-4 py-2 text-sm">
      <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
        <p className="m-0 flex min-w-0 flex-1 basis-60 flex-col gap-x-2 gap-y-1 @sm:flex-row">
          {label && <span className="shrink-0 font-medium text-destructive">{label}</span>}
          {issue.message && (
            <span
              className={cn(
                "max-h-[min(10rem,25dvh)] min-w-0 overflow-y-auto overscroll-contain whitespace-pre-wrap wrap-anywhere",
                label ? "text-foreground" : "text-destructive",
              )}
            >
              {issue.message}
            </span>
          )}
        </p>
        {recover && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={() => void recover()}>
              {issue.kind === "cancel" ? "重试停止" : "恢复与同步"}
            </Button>
            {onRetry && issue.kind === "connection" && (
              <Button variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={() => void onRetry()}>
                重试请求
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
