import { getCanvasSettings } from "@repo/api/admin";
import { canvasGetProject, canvasListCanvases, CanvasSortDirection } from "@repo/api/canvas";
import { createCanvasConversation } from "@repo/api/chat";
import { listWorkspaceMembers } from "@repo/api/iam";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { batchGetAssetReviews, listAvailableBenefitPackages } from "@/api/assetReviews";
import { getProjectForRole, listMyProjects } from "@/api/projectAccess";
import { project, type resource } from "@/domain";
import {
  batchListResourceFiles,
  batchGetResourceAssetGenerationStates,
  getProjectResourceStats,
  getResource,
  getResourceAssetGeneration,
  listResourceFiles,
  listResourceFilesPage,
  listResources,
} from "@/pages/resources/domain/actions";
import { listCanvasNodeHistories } from "@/pages/studio/domain/actions";
import { listStudioModels } from "@/pages/studio/domain/videoModels";

export const canvasQueryKeys = {
  all: ["canvas"] as const,
  projects: ["canvas", "projects"] as const,
  project: (projectId: string) => ["canvas", "projects", projectId] as const,
  projectLists: ["canvas", "project-lists"] as const,
  projectList: (params: { keyword: string; ascending: boolean; sortKey: string }) =>
    ["canvas", "project-lists", params] as const,
  roleProject: (canManage: boolean, projectId: string) => ["canvas", "role-projects", canManage, projectId] as const,
  canvasLists: ["canvas", "canvas-lists"] as const,
  canvasList: (params: {
    projectId: string;
    keyword: string;
    ascending: boolean;
    onlyMine: boolean;
    sortKey: string;
  }) => ["canvas", "canvas-lists", params] as const,
  resources: (projectId: string) => ["canvas", "resources", projectId] as const,
  resourceList: (
    projectId: string,
    params: { keyword: string; pageNum: number; pageSize: number; type?: resource.ResourceType },
  ) => ["canvas", "resources", projectId, "list", params] as const,
  resourceStats: (projectId: string) => ["canvas", "resources", projectId, "stats"] as const,
  allResources: (projectId: string, type: resource.ResourceType) =>
    ["canvas", "resources", projectId, "all", type] as const,
  resourceAssetList: (
    projectId: string,
    resourceId: string,
    params: { keyword: string; pageNum: number; pageSize: number },
  ) => ["canvas", "resources", projectId, resourceId, "assets", params] as const,
  resourceFiles: (projectId: string, resourceId: string) =>
    ["canvas", "resources", projectId, resourceId, "files"] as const,
  workspaceMembers: (workspaceId: string) => ["canvas", "workspace-members", workspaceId] as const,
  generationHistory: (projectId: string, canvasId: string, nodeId: string, revision?: string) =>
    ["canvas", "generation-history", projectId, canvasId, nodeId, revision] as const,
  benefitPackages: ["canvas", "benefit-packages"] as const,
  resourceReview: (projectId: string, resourceIds: string[]) =>
    ["canvas", "resource-review", projectId, [...resourceIds].sort()] as const,
  canvasSettings: ["canvas", "settings"] as const,
  studioModels: (projectId: string) => ["canvas", "studio-models", projectId] as const,
  resourceGeneration: (projectId: string, resourceId: string, assetId: string) =>
    ["canvas", "resource-generation", projectId, resourceId, assetId] as const,
  resourceGenerationStates: (projectId: string, resourceId: string, assetIds: string[]) =>
    ["canvas", "resource-generation-states", projectId, resourceId, [...assetIds].sort()] as const,
  assetReviews: (projectId: string, assetIds: string[]) =>
    ["canvas", "asset-reviews", projectId, [...assetIds].sort()] as const,
  conversations: ["canvas", "conversations"] as const,
  conversation: (projectId: string, canvasId: string) => ["canvas", "conversations", projectId, canvasId] as const,
};

export const canvasQueries = {
  project: (projectId: string) =>
    queryOptions({
      queryKey: canvasQueryKeys.project(projectId),
      queryFn: ({ signal }) => canvasGetProject(projectId, { signal, skipErrorNotify: true }),
    }),
  projects: (params: { keyword: string; ascending: boolean; sortKey: string }) =>
    infiniteQueryOptions({
      queryKey: canvasQueryKeys.projectList(params),
      initialPageParam: 1,
      queryFn: ({ pageParam, signal }) =>
        listMyProjects(
          {
            Filter: params.keyword.trim() ? { Keyword: params.keyword.trim() } : undefined,
            Sort: {
              Field: project.ProjectSortField.UPDATED_AT,
              Direction: params.ascending ? CanvasSortDirection.ASC : CanvasSortDirection.DESC,
            },
            Page: { PageSize: 20, PageNum: pageParam },
          },
          { signal, skipErrorNotify: true },
        ),
      getNextPageParam: (lastPage) =>
        lastPage.Page.PageNum * lastPage.Page.PageSize < lastPage.Page.Total ? lastPage.Page.PageNum + 1 : undefined,
    }),
  roleProject: (canManage: boolean, projectId: string) =>
    queryOptions({
      queryKey: canvasQueryKeys.roleProject(canManage, projectId),
      queryFn: ({ signal }) =>
        getProjectForRole(canManage, { ProjectID: projectId }, { signal, skipErrorNotify: true }),
    }),
  canvases: (params: { projectId: string; keyword: string; ascending: boolean; onlyMine: boolean; sortKey: string }) =>
    infiniteQueryOptions({
      queryKey: canvasQueryKeys.canvasList(params),
      initialPageParam: 1,
      queryFn: ({ pageParam, signal }) =>
        canvasListCanvases(
          params.projectId,
          {
            keyword: params.keyword.trim() || undefined,
            created_by_me: params.onlyMine || undefined,
            sort_direction: params.ascending ? "ASC" : "DESC",
            page_size: 20,
            page_num: pageParam,
          },
          { signal, skipErrorNotify: true },
        ),
      getNextPageParam: (lastPage) =>
        lastPage.page.page_num * lastPage.page.page_size < lastPage.page.total ? lastPage.page.page_num + 1 : undefined,
    }),
  resources: (
    projectId: string,
    params: { keyword: string; pageNum: number; pageSize: number; type?: resource.ResourceType },
  ) =>
    queryOptions({
      queryKey: canvasQueryKeys.resourceList(projectId, params),
      queryFn: ({ signal }) =>
        listResources(projectId, { ...params, ascending: false }, { signal, skipErrorNotify: true }),
      enabled: Boolean(projectId),
    }),
  resourceStats: (projectId: string) =>
    queryOptions({
      queryKey: canvasQueryKeys.resourceStats(projectId),
      queryFn: ({ signal }) => getProjectResourceStats(projectId, { signal, skipErrorNotify: true }),
      enabled: Boolean(projectId),
    }),
  allResources: (projectId: string, type: resource.ResourceType, enabled = true) =>
    queryOptions({
      queryKey: canvasQueryKeys.allResources(projectId, type),
      queryFn: async ({ signal }) => {
        const items: resource.Resource[] = [];
        for (let pageNum = 1; ; pageNum += 1) {
          const page = await listResources(
            projectId,
            { keyword: "", ascending: false, pageNum, pageSize: 100, type },
            { signal, skipErrorNotify: true },
          );
          items.push(...page.items);
          if (!page.items.length || items.length >= page.total) return items;
        }
      },
      enabled: Boolean(projectId) && enabled,
    }),
  resourceFiles: (projectId: string, resourceId: string, enabled = true) =>
    queryOptions({
      queryKey: canvasQueryKeys.resourceFiles(projectId, resourceId),
      queryFn: ({ signal }) => listResourceFiles(projectId, resourceId, { signal, skipErrorNotify: true }),
      enabled: Boolean(resourceId) && enabled,
    }),
  resourceAssets: (
    projectId: string,
    resourceId: string,
    params: { keyword: string; pageNum: number; pageSize: number },
  ) =>
    queryOptions({
      queryKey: canvasQueryKeys.resourceAssetList(projectId, resourceId, params),
      queryFn: async ({ signal }) => {
        const request = { signal, skipErrorNotify: true };
        const normalizedKeyword = params.keyword.trim().toLocaleLowerCase();
        const [resourceItem, page] = await Promise.all([
          getResource(projectId, resourceId, request),
          normalizedKeyword
            ? listResourceFiles(projectId, resourceId, request).then((allFiles) => {
                const matched = allFiles.filter((file) => file.Name.toLocaleLowerCase().includes(normalizedKeyword));
                const start = (params.pageNum - 1) * params.pageSize;
                return { items: matched.slice(start, start + params.pageSize), total: matched.length };
              })
            : listResourceFilesPage(projectId, resourceId, params.pageNum, params.pageSize, request),
        ]);
        return { resource: resourceItem, ...page };
      },
      enabled: Boolean(resourceId),
    }),
  workspaceMembers: (workspaceId: string, enabled: boolean) =>
    queryOptions({
      queryKey: canvasQueryKeys.workspaceMembers(workspaceId),
      queryFn: ({ signal }) =>
        listWorkspaceMembers(workspaceId, { status: "active" }, { signal, skipErrorNotify: true }),
      enabled: Boolean(workspaceId) && enabled,
    }),
  generationHistory: (
    projectId: string,
    canvasId: string,
    nodeId: string,
    revision: string | undefined,
    enabled: boolean,
  ) =>
    queryOptions({
      queryKey: canvasQueryKeys.generationHistory(projectId, canvasId, nodeId, revision),
      queryFn: ({ signal }) => listCanvasNodeHistories(projectId, canvasId, nodeId, { signal, skipErrorNotify: true }),
      enabled: Boolean(nodeId) && enabled,
    }),
  benefitPackages: (enabled: boolean) =>
    queryOptions({
      queryKey: canvasQueryKeys.benefitPackages,
      queryFn: ({ signal }) =>
        listAvailableBenefitPackages({ signal, skipErrorNotify: true }).then((items) =>
          [...items].sort((left, right) => Number(right.IsPreset) - Number(left.IsPreset)),
        ),
      enabled,
    }),
  resourceReview: (projectId: string, resourceIds: string[]) =>
    queryOptions({
      queryKey: canvasQueryKeys.resourceReview(projectId, resourceIds),
      queryFn: ({ signal }) => batchListResourceFiles(projectId, resourceIds, { signal, skipErrorNotify: true }),
      enabled: resourceIds.length > 0,
    }),
  canvasSettings: () =>
    queryOptions({
      queryKey: canvasQueryKeys.canvasSettings,
      queryFn: ({ signal }) => getCanvasSettings({ signal, skipErrorNotify: true }),
      staleTime: 5 * 60_000,
    }),
  studioModels: (projectId: string) =>
    queryOptions({
      queryKey: canvasQueryKeys.studioModels(projectId),
      queryFn: ({ signal }) => listStudioModels(projectId, { signal, skipErrorNotify: true }),
      enabled: Boolean(projectId),
    }),
  resourceGeneration: (projectId: string, resourceId: string, assetId: string) =>
    queryOptions({
      queryKey: canvasQueryKeys.resourceGeneration(projectId, resourceId, assetId),
      queryFn: ({ signal }) =>
        getResourceAssetGeneration(projectId, resourceId, assetId, { signal, skipErrorNotify: true }),
      enabled: Boolean(resourceId && assetId),
      staleTime: Number.POSITIVE_INFINITY,
    }),
  resourceGenerationStates: (projectId: string, resourceId: string, assetIds: string[]) =>
    queryOptions({
      queryKey: canvasQueryKeys.resourceGenerationStates(projectId, resourceId, assetIds),
      queryFn: ({ signal }) =>
        batchGetResourceAssetGenerationStates(projectId, resourceId, assetIds, {
          signal,
          skipErrorNotify: true,
        }),
      enabled: assetIds.length > 0,
      refetchInterval: assetIds.length ? 3000 : false,
    }),
  assetReviews: (projectId: string, assetIds: string[]) =>
    queryOptions({
      queryKey: canvasQueryKeys.assetReviews(projectId, assetIds),
      queryFn: ({ signal }) => batchGetAssetReviews(projectId, assetIds, signal),
      enabled: assetIds.length > 0,
      refetchInterval: assetIds.length ? 3000 : false,
    }),
  conversation: (projectId: string, canvasId: string, requestId: string) =>
    queryOptions({
      queryKey: canvasQueryKeys.conversation(projectId, canvasId),
      queryFn: ({ signal }) =>
        createCanvasConversation(
          { request_id: requestId, project_id: projectId, canvas_id: canvasId },
          { signal, skipErrorNotify: true },
        ),
      retry: false,
    }),
};
