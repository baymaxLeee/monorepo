import { canvasDeleteProject } from "@repo/api/canvas";
import { Button } from "@repo/design-system";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useDebounce } from "ahooks";
import {
  RefreshCw as IconRefresh,
  Search as IconSearch,
  Clock3 as IconClockCircle,
  EllipsisVertical as IconMoreVertical1,
  Plus as IconPlus,
  Layers3 as IconProjectFill,
  Sparkles,
  Video as IconVideoDefault,
} from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";

import emptyIllustration from "@/assets/storyboard-empty.png";
import {
  EllipsisText,
  ContentSkeleton,
  OperationMenu,
  Result,
  openDeleteConfirmDialog,
  UserLabel,
  formatDateByCurrentYear,
} from "@/components/common";
import { LoadingIndicator } from "@/components/LoadingIndicator";
import { useCanManageProjects } from "@/hooks/useCanManageProjects";
import { useInfiniteQueryScroll } from "@/hooks/useInfiniteQueryScroll";
import { canvasQueries, canvasQueryKeys } from "@/queries/canvas";
import t from "@/utils/i18n";

import { SortControl } from "../../components/SortControl";
import { ProjectCoverImage } from "../administration/ProjectCover";
import { ProjectDialog } from "../administration/ProjectDialog";
import type { ProjectDialogState } from "../administration/types";
import { ProjectSearchForm } from "./ProjectSearchForm";

import styles from "./index.module.css";

interface Project {
  id: string;
  title: string;
  createdBy: string;
  updatedAt: string;
  videos: number;
  duration: string;
  assets: number;
  thumbnail?: string;
}

const PROJECT_SORT_OPTIONS = [{ label: t("更新时间"), value: "updatedAt" }];
const PROJECT_UPDATED_AT_FORMAT = {
  currentYearFormat: "MM-DD HH:mm",
  nonCurrentYearFormat: "YYYY-MM-DD HH:mm",
};

function formatDuration(durationMillis: number) {
  const totalSeconds = Math.max(0, Math.floor(durationMillis / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function ProjectCard({
  canManageProject,
  onDelete,
  onEdit,
  project,
}: {
  canManageProject: boolean;
  onDelete: () => void;
  onEdit: () => void;
  project: Project;
}) {
  return (
    <article className="group relative w-full overflow-hidden rounded-2xl border border-transparent p-[3px] transition-colors duration-200 hover:border-foreground">
      <Link
        aria-label={t("进入项目：{title}", { title: project.title })}
        className="flex flex-col gap-4 pb-4 text-inherit no-underline"
        to={`/platform/canvas/projects/${project.id}/canvases`}
      >
        <div className={`relative aspect-video w-full overflow-hidden rounded-xl bg-muted ${styles.projectCover}`}>
          {project.thumbnail ? (
            <ProjectCoverImage
              alt={project.title}
              className={`h-full w-full object-cover ${styles.projectCoverImage}`}
              path={project.thumbnail}
              version={project.updatedAt}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[32px] text-muted-foreground">
              <span className="relative inline-flex">
                <IconVideoDefault />
                <Sparkles className="absolute -right-1 -top-1 size-3 fill-current" />
              </span>
            </div>
          )}
          <span className="absolute bottom-2 left-2 inline-flex h-6 items-center rounded-[8px] bg-black/50 px-[6px] text-sm font-medium leading-5.5 text-white">
            {t("{count} 个视频", { count: project.videos })}
          </span>
        </div>

        <div className="flex flex-col gap-1 px-3">
          <h2 className="m-0 min-w-0 type-section-title text-foreground group-hover:text-primary">
            <EllipsisText showPopover="auto" className={`w-full ${styles.projectTitle}`}>
              {project.title}
            </EllipsisText>
          </h2>
          <div className="flex items-center gap-1 truncate text-sm leading-5.5 text-muted-foreground">
            <UserLabel id={project.createdBy} stableSign={true} prefix="@" showIcon={false} />
            <span>·</span>
            <EllipsisText className="min-w-0 flex-1">
              <time>
                {t("更新时间")} {formatDateByCurrentYear(project.updatedAt, PROJECT_UPDATED_AT_FORMAT)}
              </time>
            </EllipsisText>
          </div>
        </div>
        <div className="flex h-6 items-center gap-3 px-3">
          <span className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted px-1.5 text-sm leading-5.5 text-muted-foreground group-hover:opacity-0 group-focus-within:opacity-0">
            <IconClockCircle aria-hidden size={14} strokeWidth={1.5} />
            {project.duration}
          </span>
          <span className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted px-1.5 text-sm leading-5.5 text-muted-foreground group-hover:opacity-0 group-focus-within:opacity-0">
            <IconProjectFill aria-hidden size={14} strokeWidth={1.5} />
            {t("{count} 个资产", { count: project.assets })}
          </span>
        </div>
      </Link>
      <div className={styles.cardOperations}>
        <OperationMenu
          className={styles.cardOperationMenu}
          defaultButtonType="outline"
          displayNum={1}
          menuButtonProps={{
            icon: <IconMoreVertical1 />,
            size: "icon-xs",
            variant: "outline",
          }}
          operations={[
            { name: t("编辑"), onClick: onEdit },
            ...(canManageProject
              ? [{ name: t("删除"), buttonProps: { status: "danger" as const }, onClick: onDelete }]
              : []),
          ]}
          spaceSize={8}
          buttonProps={{ size: "xs" }}
        />
      </div>
    </article>
  );
}

function ProjectCardSkeleton() {
  return (
    <div aria-hidden className="min-w-0 rounded-xl bg-background p-2">
      <ContentSkeleton
        animation
        className="aspect-video w-full shrink-0"
        image={{
          style: {
            width: "100%",
            height: "100%",
            marginRight: 0,
            borderRadius: 12,
          },
        }}
        text={false}
      />
      <ContentSkeleton animation className="mt-3" text={{ rows: 4, width: ["72%", "92%", "48%", "64%"] }} />
    </div>
  );
}

export default function ProjectsPage() {
  const [keyword, setKeyword] = useState("");
  const [ascending, setAscending] = useState(false);
  const [sortKey, setSortKey] = useState("updatedAt");
  const [dialogState, setDialogState] = useState<ProjectDialogState>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const debouncedKeyword = useDebounce(keyword, { wait: 300 });
  const canManageProjects = useCanManageProjects();
  const queryClient = useQueryClient();
  const projectsQuery = useInfiniteQuery(canvasQueries.projects({ keyword: debouncedKeyword, ascending, sortKey }));
  const projects =
    projectsQuery.data?.pages.flatMap((response) =>
      response.Items.map((item) => ({
        id: item.ProjectID,
        title: item.Name,
        createdBy: item.CreatedBy,
        updatedAt: item.UpdatedAt,
        videos: item.Stats.CanvasCount,
        duration: formatDuration(item.Stats.SelectedVideoDurationMillis),
        assets: item.Stats.ResourceCount,
        thumbnail: item.CoverImageURL,
      })),
    ) ?? [];
  useInfiniteQueryScroll(
    scrollRef,
    projects.length,
    projectsQuery.hasNextPage,
    projectsQuery.isFetchingNextPage,
    projectsQuery.fetchNextPage,
  );
  const deleteMutation = useMutation({
    mutationFn: (projectId: string) => canvasDeleteProject(projectId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: canvasQueryKeys.projectLists }),
  });

  const handleRefresh = () => {
    void queryClient.invalidateQueries({ queryKey: canvasQueryKeys.projectLists });
  };

  const handleEdit = async (projectID: string) => {
    const response = await queryClient.fetchQuery(canvasQueries.roleProject(canManageProjects, projectID));
    setDialogState({ mode: "edit", project: response.Project });
  };

  const handleDelete = (project: Project) => {
    openDeleteConfirmDialog({
      name: t("项目"),
      targetName: project.title,
      info: <span className="block px-6">{t("删除项目后不可恢复，请谨慎操作。")}</span>,
      className: "w-[400px]! max-w-[calc(100vw-48px)]!",
      async onOk() {
        await deleteMutation.mutateAsync(project.id);
      },
    });
  };

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <header className="shrink-0 px-5 pb-3 pt-4">
        <h1 className="m-0 text-[28px] font-semibold leading-10 text-foreground">{t("画布项目")}</h1>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <SortControl
              ariaLabel={t("项目排序")}
              ascending={ascending}
              onAscendingChange={setAscending}
              onValueChange={setSortKey}
              options={PROJECT_SORT_OPTIONS}
              value={sortKey}
            />

            <ProjectSearchForm
              value={keyword}
              onChange={setKeyword}
              search={async (query) => {
                const response = await queryClient.fetchInfiniteQuery(
                  canvasQueries.projects({ keyword: query, ascending, sortKey }),
                );
                const firstPage = response.pages[0];
                return {
                  total: firstPage?.Page.Total ?? 0,
                  projects: (firstPage?.Items ?? []).map(({ ProjectID, Name }) => ({ id: ProjectID, name: Name })),
                };
              }}
            />
          </div>

          <div className="flex items-center gap-3">
            {canManageProjects ? (
              <Button onClick={() => setDialogState({ mode: "create" })}>
                <IconPlus />
                {t("创建项目")}
              </Button>
            ) : null}
            <Button
              aria-label={t("刷新项目")}
              data-ea="project-list-refresh"
              onClick={handleRefresh}
              title={t("刷新项目")}
              variant="outline"
            >
              <IconRefresh className={projectsQuery.isFetching ? "animate-spin" : undefined} />
            </Button>
          </div>
        </div>
      </header>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
        {projectsQuery.isPending ? (
          <section aria-label={t("正在加载项目")} className={`grid ${styles.projectGrid}`}>
            {Array.from({ length: 4 }, (_, index) => (
              <ProjectCardSkeleton key={index} />
            ))}
          </section>
        ) : projectsQuery.error && projects.length === 0 ? (
          <Result
            status="error"
            title={t("项目加载失败")}
            extra={
              <Button variant="outline" onClick={handleRefresh}>
                {t("重新加载")}
              </Button>
            }
          />
        ) : projects.length > 0 ? (
          <section aria-label={t("项目列表")} className={`grid ${styles.projectGrid}`}>
            {projects.map((project) => (
              <ProjectCard
                canManageProject={canManageProjects}
                key={project.id}
                onDelete={() => handleDelete(project)}
                onEdit={() => void handleEdit(project.id)}
                project={project}
              />
            ))}
          </section>
        ) : debouncedKeyword.trim() ? (
          <section className="flex h-full min-h-[320px] flex-col items-center justify-center rounded-2xl bg-background text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <IconSearch className="text-lg" />
            </div>
            <p className="mb-0 mt-4 text-base font-medium text-foreground">{t("没有找到相关项目")}</p>
            <p className="mb-0 mt-1 text-sm text-muted-foreground">{t("换个关键词再试试")}</p>
          </section>
        ) : (
          <section className="flex min-h-full flex-col items-center justify-center gap-3 py-6">
            <img alt="" className="aspect-square w-48 max-w-full object-contain md:w-64" src={emptyIllustration} />
            <p className="m-0 text-xl font-medium leading-8 text-foreground">{t("暂无项目")}</p>
          </section>
        )}
        {projects.length > 0 && projectsQuery.isFetchingNextPage ? (
          <div className={styles.loadMore}>
            <LoadingIndicator />
          </div>
        ) : null}
      </div>
      <ProjectDialog
        memberOnlyEdit={!canManageProjects}
        state={dialogState}
        onClose={() => setDialogState(undefined)}
        onSuccess={handleRefresh}
      />
    </section>
  );
}
