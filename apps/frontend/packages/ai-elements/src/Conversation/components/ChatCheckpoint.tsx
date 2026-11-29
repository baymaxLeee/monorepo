import { MessageAction } from "@repo/ai-elements";
import { Spinner } from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { GitBranchIcon } from "lucide-react";
import { useRef, useState } from "react";

export function ChatCheckpoint({
  messageId,
  disabled,
  onFork,
}: {
  messageId: string;
  disabled: boolean;
  onFork: (id: string) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  async function create() {
    if (pendingRef.current || disabled) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      await onFork(messageId);
    } catch (cause) {
      setError(getErrorMessage(cause, "创建分支失败，请重试"));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }
  return (
    <div className="contents">
      <MessageAction
        disabled={disabled || pending}
        onClick={() => void create()}
        label="从此处创建分支"
        tooltip="从此处创建新会话，保留截至这条回答的对话记录"
      >
        {pending ? <Spinner /> : <GitBranchIcon />}
      </MessageAction>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </div>
  );
}
