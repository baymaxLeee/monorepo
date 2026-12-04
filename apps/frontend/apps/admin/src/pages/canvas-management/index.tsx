import {
  canvasAdminGetProject,
  canvasAdminDeleteProject,
  canvasAdminListProjects,
  type CanvasProjectDetail,
  type CanvasProjectSummary,
} from "@repo/api/canvas";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Page,
  PageHeader,
  PageTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
} from "@repo/design-system";
import { useEffect, useRef, useState } from "react";

import { useAdminIdentity } from "../../identity";
import { ProjectDetails } from "./ProjectDetails";
import { ProjectDialog } from "./ProjectDialog";

export function Component() {
  const { activeWorkspaceId, isWorkspaceAdmin, userId } = useAdminIdentity();
  const [projects, setProjects] = useState<CanvasProjectSummary[] | null>(null);
  const [projectId, setProjectId] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [dialog, setDialog] = useState<CanvasProjectDetail | null | undefined>(undefined);
  const [deleting, setDeleting] = useState<CanvasProjectSummary | null>(null);
  const projectIdRef = useRef(projectId);
  const editRequestRef = useRef(0);
  projectIdRef.current = projectId;
  useEffect(() => {
    let active = true;
    editRequestRef.current += 1;
    setDialog(undefined);
    setProjects(null);
    setProjectId("");
    setFailed(false);
    void (async () => {
      const pageSize = 100;
      const items: CanvasProjectSummary[] = [];
      for (let pageNum = 1; ; pageNum += 1) {
        const result = await canvasAdminListProjects({ page_size: pageSize, page_num: pageNum });
        items.push(...result.items);
        if (result.items.length === 0 || items.length >= result.page.total) return items;
      }
    })()
      .then((items) => {
        if (active) {
          setProjects(items);
          setProjectId(items[0]?.project_id ?? "");
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [activeWorkspaceId, attempt]);
  async function editProject() {
    const requestedProjectId = projectIdRef.current;
    const request = ++editRequestRef.current;
    const response = await canvasAdminGetProject(requestedProjectId);
    if (request === editRequestRef.current && projectIdRef.current === requestedProjectId) {
      setDialog(response.project);
    }
  }
  const projectItems = (projects ?? []).map((item) => ({ value: item.project_id, label: item.name }));
  return (
    <Page>
      <PageHeader>
        <PageTitle>创作项目管理</PageTitle>
        {isWorkspaceAdmin ? <Button onClick={() => setDialog(null)}>创建项目</Button> : null}
      </PageHeader>
      {failed ? (
        <Button onClick={() => setAttempt((value) => value + 1)}>加载失败，重试</Button>
      ) : !projects ? (
        <Skeleton className="h-40" />
      ) : projects.length === 0 ? (
        <p className="text-muted-foreground">当前工作空间暂无创作项目。</p>
      ) : (
        <div className="space-y-6">
          <div className="flex items-center gap-3">
            <Select
              items={projectItems}
              value={projectId || null}
              onValueChange={(value) => {
                if (value === null) return;
                editRequestRef.current += 1;
                setProjectId(value);
              }}
            >
              <SelectTrigger aria-label="当前创作项目" className="w-80">
                <SelectValue placeholder="选择项目" />
              </SelectTrigger>
              <SelectContent>
                {projectItems.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {isWorkspaceAdmin ? (
              <>
                <Button variant="outline" onClick={() => void editProject()}>
                  编辑项目
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => setDeleting(projects.find((item) => item.project_id === projectId) ?? null)}
                >
                  删除项目
                </Button>
              </>
            ) : null}
          </div>
          <ProjectDetails
            key={`${activeWorkspaceId}:${projectId}`}
            projectId={projectId}
            workspaceId={activeWorkspaceId ?? ""}
            canManageMembers={isWorkspaceAdmin}
          />
        </div>
      )}
      <ProjectDialog
        key={dialog === undefined ? "closed" : (dialog?.project_id ?? "create")}
        value={dialog}
        workspaceId={activeWorkspaceId ?? ""}
        currentUserId={userId ?? ""}
        onClose={() => setDialog(undefined)}
        onSaved={() => setAttempt((value) => value + 1)}
      />
      <AlertDialog open={Boolean(deleting)} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除项目？</AlertDialogTitle>
            <AlertDialogDescription>删除后项目及其画布将不可访问，请谨慎操作。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!deleting) return;
                void canvasAdminDeleteProject(deleting.project_id).then(() => {
                  setDeleting(null);
                  setAttempt((value) => value + 1);
                });
              }}
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Page>
  );
}
