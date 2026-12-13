import { listProviders, type ModelProvider } from "@repo/api/ai-gateway";
import { usePlatformStore } from "@repo/shared/platform";
import { useQuery } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";

const empty: Pick<ModelProvider, "id" | "model" | "is_default">[] = [];

// New, cloud and local conversations use the platform's cache lifetime. Only
// cache the fields needed by the picker. The selected model belongs to a session.
export function useChatModels() {
  const scope = usePlatformStore(
    useShallow(({ user }) => [user?.id, user?.activeWorkspace?.tenantId, user?.activeWorkspace?.workspaceId]),
  );
  const query = useQuery({
    queryKey: ["chat-models", ...scope],
    queryFn: async ({ signal }) => {
      const providers = await listProviders({ signal, skipErrorNotify: true });
      return providers
        .filter((provider) => provider.provider_kind === "chat" && provider.is_enabled)
        .map(({ id, model, is_default }) => ({ id, model, is_default }));
    },
  });
  return {
    models: query.data ?? empty,
    onRetryModels:
      query.isError && !query.data
        ? () => {
            void query.refetch();
          }
        : undefined,
  };
}
