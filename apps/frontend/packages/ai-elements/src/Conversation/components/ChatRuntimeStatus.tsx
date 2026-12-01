import type { ChatUIDataTypes } from "../lib/chat-message";
import { contextCompactionStatusText } from "../lib/runtime-status";

export function ChatRuntimeStatus({
  contextCompaction,
  settingsPending,
}: {
  contextCompaction: ChatUIDataTypes["context-compaction"] | null;
  settingsPending: boolean;
}) {
  if (!settingsPending && !contextCompaction) return null;

  return (
    <div role="status" className="mx-auto flex w-full max-w-3xl flex-col gap-1 px-4 text-sm text-muted-foreground">
      {settingsPending ? <p className="m-0">配置已更新，将在下次模型调用时生效…</p> : null}
      {contextCompaction ? <p className="m-0">{contextCompactionStatusText(contextCompaction)}</p> : null}
    </div>
  );
}
