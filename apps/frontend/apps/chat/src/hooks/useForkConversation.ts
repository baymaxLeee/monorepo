import { useIdempotentSubmission } from "@repo/ai-elements/conversation/hooks/useIdempotentSubmission";
import { forkConversation } from "@repo/api/chat";
import { useCallback } from "react";
import { useNavigate } from "react-router-dom";

export function useForkConversation(conversationId: string) {
  const navigate = useNavigate();
  const submit = useIdempotentSubmission();
  return useCallback(
    (messageId: string) =>
      submit(JSON.stringify([conversationId, messageId]), async (requestId) => {
        const result = await forkConversation(
          conversationId,
          { message_id: messageId, request_id: requestId },
          { skipErrorNotify: true },
        );
        navigate(`/platform/chat/conversations/${result.id}`, { state: { refreshConversationHistory: true } });
      }),
    [conversationId, navigate, submit],
  );
}
