import {
  listMessageFeedback,
  setMessageFeedback,
  type MessageFeedbackList,
  type SetMessageFeedbackBody,
  type MessageRating,
} from "@repo/api/chat";
import { usePlatformStore } from "@repo/shared/platform";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

export function useMessageFeedback(
  mode: "cloud" | "local",
  sessionId: string,
  verifyReply?: (id: string) => Promise<SetMessageFeedbackBody["local_target"] | void>,
) {
  const user = usePlatformStore((state) => state.user);
  const workspace = user?.activeWorkspace;
  const key = useMemo(
    () => ["message-feedback", user?.id, workspace?.tenantId, workspace?.workspaceId, mode, sessionId],
    [user?.id, workspace?.tenantId, workspace?.workspaceId, mode, sessionId],
  );
  const client = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => listMessageFeedback(mode, sessionId, { signal, skipErrorNotify: true }),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const { mutateAsync } = useMutation({
    mutationFn: async ({ messageId, rating }: { messageId: string; rating: MessageRating | null }) => {
      const localTarget = await verifyReply?.(messageId);
      await setMessageFeedback(
        mode,
        sessionId,
        { message_id: messageId, rating: rating ?? "clear", ...(localTarget ? { local_target: localTarget } : {}) },
        { skipErrorNotify: true },
      );
    },
    onSuccess: async (_data, { messageId, rating }) => {
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData<MessageFeedbackList>(key, (previous) => {
        if (!previous) return previous;
        const ratings = { ...previous.ratings };
        if (rating) ratings[messageId] = rating;
        else delete ratings[messageId];
        return { ratings };
      });
      await client.invalidateQueries({ queryKey: key, exact: true });
    },
  });
  const save = useCallback(
    (messageId: string, rating: MessageRating | null) => mutateAsync({ messageId, rating }),
    [mutateAsync],
  );
  return { query, save };
}
