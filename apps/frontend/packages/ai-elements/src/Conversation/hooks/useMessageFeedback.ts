import {
  listMessageFeedback,
  setMessageFeedback,
  type MessageFeedbackList,
  type SetMessageFeedbackBody,
  type MessageRating,
} from "@repo/api/chat";
import { usePlatformStore } from "@repo/runtime";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

export function useMessageFeedback(
  mode: "cloud" | "local",
  threadId: string,
  verifyReply?: (id: string) => Promise<SetMessageFeedbackBody["local_target"] | void>,
) {
  const user = usePlatformStore((state) => state.user);
  const workspace = user?.activeWorkspace;
  const key = useMemo(
    () => ["message-feedback", user?.id, workspace?.tenantId, workspace?.workspaceId, mode, threadId],
    [user?.id, workspace?.tenantId, workspace?.workspaceId, mode, threadId],
  );
  const client = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => listMessageFeedback(mode, threadId, { signal, skipErrorNotify: true }),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const save = useCallback(
    async (messageId: string, rating: MessageRating | null) => {
      const localTarget = await verifyReply?.(messageId);
      await setMessageFeedback(
        mode,
        threadId,
        { message_id: messageId, rating: rating ?? "clear", ...(localTarget ? { local_target: localTarget } : {}) },
        { skipErrorNotify: true },
      );
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData<MessageFeedbackList>(key, (previous) => {
        if (!previous) return previous;
        const ratings = { ...previous.ratings };
        if (rating) ratings[messageId] = rating;
        else delete ratings[messageId];
        return { ratings };
      });
      void client.invalidateQueries({ queryKey: key, exact: true });
    },
    [client, key, mode, threadId, verifyReply],
  );
  return { query, save };
}
