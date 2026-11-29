import type { Chat } from "@ai-sdk/react";
import type { ChatRequestOptions } from "ai";
import { useCallback } from "react";

import type { ChatUIMessage } from "../lib/chat-message";

export type ClientToolContinuation = Readonly<{
  canContinue: () => boolean;
  pending: { current: boolean };
  requestOptions?: ChatRequestOptions;
}>;

export function useClientToolContinuation(chat: Chat<ChatUIMessage>, continuation: ClientToolContinuation) {
  const { canContinue, pending, requestOptions } = continuation;
  const onAnswerClientTool = useCallback(
    (toolName: string, toolCallId: string, output: unknown) => {
      if (!canContinue()) return;
      pending.current = true;
      void chat.addToolOutput({
        tool: toolName,
        toolCallId,
        output: toolName === "ask_user" ? { ok: true, status: "completed", data: output } : output,
        options: requestOptions,
      });
    },
    [canContinue, chat, pending, requestOptions],
  );
  const onToolApproval = useCallback(
    (id: string, approved: boolean) => {
      if (!canContinue()) return;
      pending.current = true;
      void chat.addToolApprovalResponse({ id, approved, options: requestOptions });
    },
    [canContinue, chat, pending, requestOptions],
  );
  return { onAnswerClientTool, onToolApproval };
}
