export type MessageRating = "up" | "down";
type MessageFeedbackList = { ratings: Record<string, MessageRating> };
export interface FeedbackStore {
  list(signal: AbortSignal): Promise<MessageFeedbackList>;
  set(messageId: string, rating: MessageRating | null): Promise<void>;
}
import { usePlatformStore } from "@repo/shared/platform";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

export function useMessageFeedback(mode: "cloud" | "local", sessionId: string, store: FeedbackStore | undefined) {
  const user = usePlatformStore((state) => state.user);
  const workspace = user?.activeWorkspace;
  const key = useMemo(
    () => ["message-feedback", user?.id, workspace?.tenantId, workspace?.workspaceId, mode, sessionId],
    [user?.id, workspace?.tenantId, workspace?.workspaceId, mode, sessionId],
  );
  const client = useQueryClient();
  const query = useQuery({
    queryKey: key,
    enabled: !!store,
    queryFn: ({ signal }) => store!.list(signal),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const { mutateAsync } = useMutation({
    mutationFn: async ({ messageId, rating }: { messageId: string; rating: MessageRating | null }) => {
      if (!store) return;
      await store.set(messageId, rating);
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
