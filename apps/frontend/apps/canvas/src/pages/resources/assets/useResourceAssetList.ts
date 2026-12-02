import { useQuery } from "@tanstack/react-query";
import { useDebounce } from "ahooks";
import { useCallback, useEffect, useState } from "react";

import { resource } from "@/domain";
import { canvasQueries } from "@/queries/canvas";
import t from "@/utils/i18n";

import { DEFAULT_RESOURCE_PAGE_SIZE } from "../domain/paginationRules";

export function useResourceAssetList({
  projectId,
  resourceId,
  item,
  onLoaded,
}: {
  projectId: string;
  resourceId: string;
  item?: resource.Resource;
  onLoaded: (items: resource.ResourceAsset[]) => void;
}) {
  const [pageNum, setPageNum] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_RESOURCE_PAGE_SIZE);
  const [operationError, setOperationError] = useState("");
  const [keyword, setKeyword] = useState("");
  const debouncedKeyword = useDebounce(keyword, { wait: 300 });
  const query = useQuery(
    canvasQueries.resourceAssets(projectId, resourceId, {
      keyword: debouncedKeyword,
      pageNum,
      pageSize,
    }),
  );
  const files = query.data?.items ?? [];
  const currentResource = query.data?.resource ?? item;

  const resourceType = currentResource?.Type ?? item?.Type;
  const materialName = resourceType === resource.ResourceType.CHARACTER ? t("形象") : t("素材");

  useEffect(() => {
    if (query.data) onLoaded(query.data.items);
  }, [onLoaded, query.data]);

  useEffect(() => {
    if (pageNum > 1 && query.data && !query.data.items.length && query.data.total > 0) {
      setPageNum(Math.max(1, Math.ceil(query.data.total / pageSize)));
    }
  }, [pageNum, pageSize, query.data]);

  const load = useCallback(async () => {
    setOperationError("");
    const result = await query.refetch();
    return result.data?.items;
  }, [query.refetch]);

  const resetList = () => {
    setPageNum(1);
    setPageSize(DEFAULT_RESOURCE_PAGE_SIZE);
    setOperationError("");
  };
  return {
    files,
    total: query.data?.total ?? 0,
    pageNum,
    setPageNum,
    pageSize,
    setPageSize,
    currentResource,
    loading: query.isPending,
    error: operationError || (query.isError ? t("{materialName}列表加载失败", { materialName }) : ""),
    setError: setOperationError,
    keyword,
    setKeyword,
    debouncedKeyword,
    load,
    resetList,
  };
}
