import { type RefObject, useCallback, useEffect } from "react";

export function useInfiniteQueryScroll(
  target: RefObject<HTMLElement | null>,
  itemCount: number,
  hasNextPage: boolean,
  isFetchingNextPage: boolean,
  fetchNextPage: () => Promise<unknown>,
) {
  const loadMoreIfNeeded = useCallback(() => {
    const element = target.current;
    if (!element || !hasNextPage || isFetchingNextPage) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight <= 240) {
      void fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetchingNextPage, target]);

  useEffect(() => {
    const element = target.current;
    if (!element) return;
    element.addEventListener("scroll", loadMoreIfNeeded, { passive: true });
    loadMoreIfNeeded();
    return () => element.removeEventListener("scroll", loadMoreIfNeeded);
  }, [itemCount, loadMoreIfNeeded, target]);
}
