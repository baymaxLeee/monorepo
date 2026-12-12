import { Spinner } from "@repo/design-system";
import { cn } from "@repo/shared";
import { CircleAlertIcon, SlidersHorizontalIcon } from "lucide-react";
import { memo, type ComponentProps } from "react";

import type { ChatUIDataTypes } from "../lib/chat-message";
import { ChatSessionIssue } from "./ChatSessionIssue";

const retryReasons: Record<ChatUIDataTypes["model-retry"]["reason"], string> = {
  dns: "模型服务域名解析失败",
  timeout: "模型连接超时",
  connection_reset: "模型连接被重置",
  incomplete_stream: "模型响应流提前中断",
  provider_unavailable: "模型服务暂时不可用",
};

type RuntimeStatusProps = Partial<ComponentProps<typeof ChatSessionIssue>> & {
  contextCompaction?: ChatUIDataTypes["context-compaction"] | null;
  modelRetry?: ChatUIDataTypes["model-retry"] | null;
  settingsPending?: boolean;
};

export const ChatRuntimeStatus = memo(function ChatRuntimeStatus({
  contextCompaction,
  modelRetry,
  settingsPending,
  issue,
  onRecover,
  onRetry,
  onStop,
}: RuntimeStatusProps) {
  if (issue) return <ChatSessionIssue issue={issue} onRecover={onRecover} onStop={onStop} onRetry={onRetry} />;

  const compaction =
    contextCompaction?.state === "started"
      ? contextCompaction.phase === "history"
        ? "压缩历史消息"
        : "压缩上下文"
      : null;
  const retry = modelRetry?.state === "recovered" ? null : modelRetry;
  if (!settingsPending && !compaction && !retry) return null;
  const failed = retry?.state === "failed";
  return (
    <div
      role={failed ? "alert" : "status"}
      aria-atomic="true"
      className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-1.5 px-4 py-1.5 text-sm text-muted-foreground"
    >
      {(retry || compaction) && (
        <p className="m-0 flex items-start gap-2">
          {failed ? (
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
          ) : (
            <Spinner aria-hidden="true" className="mt-0.5 shrink-0 motion-reduce:animate-none" />
          )}
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className={cn("font-medium text-foreground", failed && "text-destructive")}>
              {retry ? (failed ? "重连失败" : "正在重连") : `正在${compaction}`}
              {retry && (
                <span className="ml-1.5 tabular-nums">
                  {retry.attempt}/{retry.maxAttempts}
                </span>
              )}
            </span>
            <span className="text-xs">
              {retry && compaction && `${compaction} · `}
              {retry ? retryReasons[retry.reason] : "完成后自动继续"}
            </span>
          </span>
        </p>
      )}
      {settingsPending && (
        <p className="m-0 flex items-start gap-2">
          <SlidersHorizontalIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          配置已更新，将在下次模型调用时生效
        </p>
      )}
    </div>
  );
});
