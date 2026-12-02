import type { ApiRequestConfig } from "@repo/api";
import { canvasAdminGetProject, canvasGetProject, canvasListProjects } from "@repo/api/canvas";

import type { project } from "@/domain";

function stats(value: { canvas_count: number; resource_count: number; selected_video_duration_millis: number }) {
  return {
    CanvasCount: value.canvas_count,
    ResourceCount: value.resource_count,
    SelectedVideoDurationMillis: value.selected_video_duration_millis,
  };
}

export async function listMyProjects(
  request: project.ListProjectsByMemberRequest,
  options?: ApiRequestConfig,
): Promise<project.ListProjectsByMemberResponse> {
  const response = await canvasListProjects(
    {
      keyword: request.Filter?.Keyword?.trim() || undefined,
      sort_direction: request.Sort?.Direction === 1 ? "ASC" : "DESC",
      page_num: request.Page.PageNum,
      page_size: request.Page.PageSize,
    },
    options,
  );
  const items = response.items.map((item) => ({
    ProjectID: item.project_id,
    Name: item.name,
    CoverImageAssetID: item.cover_image_asset_id,
    CoverImageRevisionID: item.cover_image_revision_id,
    CoverImageURL: item.cover_image_url,
    CreatedBy: item.created_by,
    CreatedAt: item.created_at,
    UpdatedAt: item.updated_at,
    Stats: stats(item.stats),
  }));
  return {
    Items: items,
    Page: {
      Total: response.page.total,
      PageNum: response.page.page_num,
      PageSize: response.page.page_size,
      TotalPage: response.page.total_page,
    },
  };
}

export async function getProjectForRole(
  canManageProjects: boolean,
  request: project.GetProjectRequest,
  options?: ApiRequestConfig,
) {
  if (canManageProjects) {
    const value = (await canvasAdminGetProject(request.ProjectID, options)).project;
    return {
      Project: {
        ProjectID: value.project_id,
        Name: value.name,
        CoverImageAssetID: value.cover_image_asset_id,
        CoverImageRevisionID: value.cover_image_revision_id,
        CoverImageURL: value.cover_image_url,
        CreatedBy: value.created_by,
        CreatedAt: value.created_at,
        UpdatedAt: value.updated_at,
        Stats: stats(value.stats),
        MemberUserIDs: value.member_user_ids,
        UsageLimit: value.usage_limit,
        UsedAmount: value.used_amount,
      },
    };
  }
  const value = (await canvasGetProject(request.ProjectID, options)).project;
  return {
    Project: {
      ProjectID: value.project_id,
      Name: value.name,
      CoverImageAssetID: value.cover_image_asset_id,
      CoverImageRevisionID: value.cover_image_revision_id,
      CoverImageURL: value.cover_image_url,
      CreatedBy: value.created_by,
      CreatedAt: value.created_at,
      UpdatedAt: value.updated_at,
      Stats: stats(value.stats),
    },
  };
}
