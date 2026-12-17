import {
  canvasAdminGetProject,
  canvasAdminDeleteProject,
  canvasAdminListProjects,
  canvasAdminUpdateProject,
  canvasAdminCreateProject,
  type CanvasAdminUpdateProjectBody,
  type CanvasProjectSummary,
} from "@repo/api/canvas";
import { listWorkspaceMembers } from "@repo/api/iam";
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
  toast,
} from "@repo/design-system";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { useAdminIdentity } from "../../identity";
import { ProjectDetails } from "./ProjectDetails";
import { ProjectDialog } from "./ProjectDialog";

export function Component() {
  const { activeWorkspaceId, isWorkspaceAdmin, userId } = useAdminIdentity();
  if (!activeWorkspaceId || !userId) return null;
  return (
    <Projects
      key={JSON.stringify([userId, activeWorkspaceId, isWorkspaceAdmin])}
      workspaceId={activeWorkspaceId}
      userId={userId}
      isWorkspaceAdmin={isWorkspaceAdmin}
    />
  );
}

function Projects({
  workspaceId,
  userId,
  isWorkspaceAdmin,
}: {
  workspaceId: string;
  userId: string;
  isWorkspaceAdmin: boolean;
}) {
  const client = useQueryClient();
  const scope = ["admin", "canvas-projects", userId, workspaceId, isWorkspaceAdmin] as const;
  const [selected, setSelected] = useState("");
  const [dialog, setDialog] = useState<{ id?: string } | null>(null);
  const [deleting, setDeleting] = useState<string>();
  const list = useQuery({
    queryKey: [...scope, "list"],
    queryFn: async ({ signal }) => {
      const items: CanvasProjectSummary[] = [];
      for (let page = 1; ; page++) {
        signal.throwIfAborted();
        const result = await canvasAdminListProjects(
          { page_num: page, page_size: 100 },
          { signal, skipErrorNotify: true },
        );
        items.push(...result.items);
        if (!result.items.length || items.length >= result.page.total) return items;
      }
    },
  });
  const projects = list.data;
  const projectId =
    projects?.find((item) => item.project_id === selected)?.project_id ?? projects?.[0]?.project_id ?? "";
  const detail = useQuery({
    queryKey: [...scope, "detail", projectId],
    enabled: !!projectId,
    queryFn: async ({ signal }) => (await canvasAdminGetProject(projectId, { signal, skipErrorNotify: true })).project,
  });
  const roster = useQuery({
    queryKey: [...scope, "members", "active"],
    enabled: !!projectId || (dialog !== null && !dialog.id),
    queryFn: ({ signal }) => listWorkspaceMembers(workspaceId, { status: "active" }, { signal, skipErrorNotify: true }),
  });
  const save = useMutation({
    mutationFn: async ({ id, body }: { id?: string; body: CanvasAdminUpdateProjectBody; success: string }) => {
      if (id) await canvasAdminUpdateProject(id, body);
      else await canvasAdminCreateProject(body);
    },
    onSuccess: async (_, input) => {
      toast.add({ type: "success", title: input.success });
      setDialog(null);
      await Promise.all([
        client.invalidateQueries({ queryKey: [...scope, "list"] }),
        input.id && client.invalidateQueries({ queryKey: [...scope, "detail", input.id] }),
      ]);
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => canvasAdminDeleteProject(id),
    onSuccess: async (_, id) => {
      setDeleting(undefined);
      await client.invalidateQueries({ queryKey: [...scope, "list"] });
      client.removeQueries({ queryKey: [...scope, "detail", id] });
    },
  });
  const busy = save.isPending || remove.isPending;
  const project = detail.data;
  const editing = dialog?.id === projectId ? project : undefined;
  const projectItems = (projects ?? []).map((item) => ({ value: item.project_id, label: item.name }));
  return (
    <Page>
      <PageHeader>
        <PageTitle>创作项目管理</PageTitle>
        {isWorkspaceAdmin ? (
          <Button disabled={busy} onClick={() => setDialog({})}>
            创建项目
          </Button>
        ) : null}
      </PageHeader>
      {list.isError ? (
        <Button onClick={() => void list.refetch()}>加载失败，重试</Button>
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
                setSelected(value);
                setDialog(null);
                setDeleting(undefined);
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
                <Button variant="outline" disabled={!project || busy} onClick={() => setDialog({ id: projectId })}>
                  编辑项目
                </Button>
                <Button variant="destructive" disabled={busy} onClick={() => setDeleting(projectId)}>
                  删除项目
                </Button>
              </>
            ) : null}
          </div>
          {detail.isError || roster.isError ? (
            <Button
              onClick={() => {
                void detail.refetch();
                void roster.refetch();
              }}
            >
              加载失败，重试
            </Button>
          ) : !project || !roster.data ? (
            <Skeleton className="h-64" />
          ) : (
            <ProjectDetails
              key={projectId}
              project={project}
              members={roster.data}
              canManageMembers={isWorkspaceAdmin}
              saving={busy}
              onSave={(body, success, onSuccess) => save.mutate({ id: projectId, body, success }, { onSuccess })}
            />
          )}
        </div>
      )}
      {dialog && (!dialog.id || editing) ? (
        <ProjectDialog
          key={dialog.id ?? "create"}
          value={editing ?? null}
          directory={roster.data}
          failed={roster.isError}
          onRetry={() => void roster.refetch()}
          currentUserId={userId}
          onClose={() => setDialog(null)}
          saving={busy}
          onSave={(body) => save.mutate({ id: dialog.id, body, success: dialog.id ? "项目已更新" : "项目已创建" })}
        />
      ) : null}
      <AlertDialog
        open={deleting === projectId}
        onOpenChange={(open) => {
          if (!open) setDeleting(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除项目？</AlertDialogTitle>
            <AlertDialogDescription>删除后项目及其画布将不可访问，请谨慎操作。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={() => {
                if (deleting && deleting === projectId) remove.mutate(deleting);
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
