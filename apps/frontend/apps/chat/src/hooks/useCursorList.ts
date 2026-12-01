import { getErrorMessage } from "@repo/shared";
import {
  type InfiniteData,
  type QueryClient,
  type QueryKey,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef } from "react";

type CursorPage<T, C> = { items: T[]; next: C | null };
type Update<T> = (current: T[] | null) => T[] | null;

function projectItems<T extends { id: string }, C>(data: InfiniteData<CursorPage<T, C>, C | null> | undefined) {
  if (!data) return null;
  const seen = new Set<string>();
  return data.pages.flatMap((page) =>
    page.items.filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    }),
  );
}

export async function mutateCursorListQueries<T extends { id: string }>(
  client: QueryClient,
  queryKey: QueryKey,
  apply: (current: T[]) => T[],
) {
  await client.cancelQueries({ queryKey });
  client.setQueriesData<InfiniteData<CursorPage<T, unknown>, unknown | null>>(
    { queryKey },
    (existing) =>
      existing && {
        ...existing,
        pages: [{ items: apply(projectItems(existing) ?? []), next: existing.pages.at(-1)?.next ?? null }],
        pageParams: [null],
      },
  );
}

export function useCursorList<T extends { id: string }, C>(
  queryKey: QueryKey,
  read: (cursor: C | null, signal: AbortSignal) => Promise<CursorPage<T, C>>,
  enabled = true,
) {
  const client = useQueryClient();
  const updates = useRef<Array<{ revision: number; apply: Update<T> }>>([]);
  const revision = useRef(0);
  const activeRequests = useRef(new Map<symbol, number>());
  const failedPage = useRef<{ cursor: C | null } | null>(null);
  const query = useInfiniteQuery({
    queryKey,
    enabled,
    initialPageParam: null as C | null,
    queryFn: async ({ pageParam, signal }) => {
      const startedAt = revision.current;
      const request = Symbol();
      activeRequests.current.set(request, startedAt);
      const cursor = pageParam as C | null;
      try {
        const page = await read(cursor, signal);
        failedPage.current = null;
        const concurrent = updates.current.filter((update) => update.revision > startedAt);
        return concurrent.length === 0
          ? page
          : {
              ...page,
              items: concurrent.reduce<T[] | null>((items, update) => update.apply(items), page.items) ?? [],
            };
      } catch (error) {
        if (!signal.aborted) failedPage.current = { cursor };
        throw error;
      } finally {
        activeRequests.current.delete(request);
        const oldestActiveRevision = activeRequests.current.size
          ? Math.min(...activeRequests.current.values())
          : revision.current;
        updates.current = updates.current.filter((update) => update.revision > oldestActiveRevision);
      }
    },
    getNextPageParam: (page) => page.next ?? undefined,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: false,
  });
  const mutate = useCallback(
    (apply: Update<T>) => {
      const update = { revision: ++revision.current, apply };
      updates.current.push(update);
      const existing = client.getQueryData<InfiniteData<CursorPage<T, C>, C | null>>(queryKey);
      if (!existing) {
        client.setQueryData<InfiniteData<CursorPage<T, C>, C | null>>(queryKey, {
          pages: [{ items: apply(null) ?? [], next: null }],
          pageParams: [null],
        });
        return;
      }
      void client.cancelQueries({ queryKey, exact: true });
      const projected = apply(projectItems(existing));
      client.setQueryData<InfiniteData<CursorPage<T, C>, C | null>>(queryKey, {
        ...existing,
        pages: [{ items: projected ?? [], next: existing.pages.at(-1)?.next ?? null }],
        pageParams: [null],
      });
    },
    [client, queryKey],
  );
  const refresh = useCallback(async () => {
    await client.resetQueries({ queryKey, exact: true });
  }, [client, queryKey]);
  const loadMore = useCallback(async () => {
    if (query.hasNextPage && !query.isFetchingNextPage) await query.fetchNextPage({ cancelRefetch: false });
  }, [query]);
  const retry = useCallback(async () => {
    if (failedPage.current && failedPage.current.cursor !== null) await query.fetchNextPage({ cancelRefetch: false });
    else await query.refetch();
  }, [query]);
  return {
    items: projectItems(query.data),
    setItems: mutate,
    mutate,
    loading: query.isPending || query.isFetchingNextPage,
    error: query.error ? getErrorMessage(query.error) : null,
    refresh,
    retry,
    hasMore: Boolean(query.hasNextPage),
    loadMore,
  };
}
