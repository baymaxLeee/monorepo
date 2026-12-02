import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useDebounce } from "ahooks";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";

import { canvasQueries, canvasQueryKeys } from "@/queries/canvas";

import { parseResourceListRouteState, writeResourceListRouteState } from "../domain/routeState";

export function useResourceList(projectId: string) {
  const [searchParams, setSearchParams] = useSearchParams();
  const currentSearch = searchParams.toString();
  const canonicalSearch = writeResourceListRouteState(searchParams, {}).toString();
  const { page: pageNum, pageSize, type: selectedType } = parseResourceListRouteState(searchParams);
  const [keyword, setKeyword] = useState("");
  const queryClient = useQueryClient();
  const debouncedKeyword = useDebounce(keyword, { wait: 300 });
  const listQuery = useQuery(
    canvasQueries.resources(projectId, {
      keyword: debouncedKeyword,
      pageNum,
      pageSize,
      type: selectedType,
    }),
  );
  const statsQuery = useQuery(canvasQueries.resourceStats(projectId));
  const isSearching = Boolean(keyword.trim());
  const searchResultCountReady = isSearching && !listQuery.isFetching && keyword.trim() === debouncedKeyword.trim();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: canvasQueryKeys.resources(projectId) });
  useEffect(() => {
    if (currentSearch !== canonicalSearch) {
      setSearchParams(canonicalSearch, { replace: true });
    }
  }, [canonicalSearch, currentSearch, setSearchParams]);

  useEffect(() => {
    const response = listQuery.data;
    if (pageNum <= 1 || !response || response.items.length || response.total <= 0) return;
    setSearchParams(
      (current) =>
        writeResourceListRouteState(current, {
          page: Math.max(1, Math.ceil(response.total / pageSize)),
        }),
      { replace: true },
    );
  }, [listQuery.data, pageNum, pageSize, setSearchParams]);

  return {
    debouncedKeyword,
    pageNum,
    pageSize,
    selectedType,
    setSearchParams,
    keyword,
    setKeyword,
    refresh,
    resourceStats: statsQuery.data,
    items: listQuery.data?.items ?? [],
    total: listQuery.data?.total ?? 0,
    loading: listQuery.isPending,
    error: listQuery.error,
    isSearching,
    searchResultCountReady,
  };
}
