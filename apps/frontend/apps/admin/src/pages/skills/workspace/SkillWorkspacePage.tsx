import { authFetch } from "@repo/api";
import {
  attachSkillAsset,
  createSkillNode,
  deleteSkillNode,
  getSkill,
  getSkillFile,
  getSkillWorkspace,
  moveSkillNode,
  importSkillArchive,
  publishSkill,
  prepareSkillUpload,
  renameSkillNode,
  type Skill,
  type SkillFileNode,
  type SkillNodeMutationResult,
  type SkillValidationResult,
  updateSkillFileContent,
  validateSkill,
} from "@repo/api/admin";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Page,
  PageActions,
  PageDescription,
  PageHeader,
  PageHeaderContent,
  PageTitle,
  Skeleton,
  toast,
} from "@repo/design-system";
import {
  ChangeAction,
  type FileChange,
  type FileNode,
  FileWorkspace,
  type FileWorkspaceRef,
} from "@repo/editors/file-workspace";
import { getErrorMessage, randomId } from "@repo/shared";
import { UploadIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

function notifyValidationResult(result: SkillValidationResult) {
  if (result.ok) {
    toast.add({ type: "success", title: "验证通过，当前工作区可以发布" });
    return;
  }
  const detail = (result.issues ?? []).map((issue) => `${issue.path}: ${issue.message}`).join("；");
  toast.add({ type: "error", title: detail || "验证未通过" });
}

function editorTree(nodes: SkillFileNode[]): FileNode[] {
  return nodes.map((node) => ({
    ...node,
    contentReadOnly: node.storage_kind === "asset",
    children: node.children ? editorTree(node.children) : node.children,
  }));
}

export function SkillWorkspacePage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const workspaceRef = useRef<FileWorkspaceRef>(null);
  const etagsRef = useRef(new Map<string, string>());
  const saveRef = useRef<Promise<number> | null>(null);
  const workspaceSeqRef = useRef(1);
  const [skill, setSkill] = useState<Skill | null>(null);
  const [tree, setTree] = useState<FileNode[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [detail, workspace] = await Promise.all([getSkill(id), getSkillWorkspace(id)]);
      const etags = new Map<string, string>();
      const collectEtags = (nodes: SkillFileNode[]) => {
        for (const node of nodes) {
          etags.set(node.id, node.etag);
          if (node.children) {
            collectEtags(node.children);
          }
        }
      };
      collectEtags(workspace.tree);
      etagsRef.current = etags;
      setSkill(detail);
      setTree(editorTree(workspace.tree));
      workspaceSeqRef.current = workspace.workspace_seq;
      setDirty(false);
    } catch (reason) {
      setError(getErrorMessage(reason));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (!dirty) {
        return;
      }
      event.preventDefault();
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);

  const handleLoadContent = useCallback(
    async (nodeId: string) => {
      const file = await getSkillFile(id, nodeId);
      etagsRef.current.set(nodeId, file.etag);
      if (file.storage_kind === "asset") {
        return [
          `Binary Asset: ${file.mime_type ?? "application/octet-stream"}`,
          `Size: ${file.size_bytes ?? 0} bytes`,
          `SHA-256: ${file.sha256 ?? "unknown"}`,
          file.url ? `Download: ${file.url}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      }
      return file.content ?? "";
    },
    [id],
  );

  const handleWorkspaceChange = useCallback(() => {
    setDirty(true);
  }, []);

  async function save(options?: { silent?: boolean }): Promise<number> {
    if (saveRef.current) return saveRef.current;
    const pending = (async () => {
      const workspace = workspaceRef.current;
      const changes = workspace?.getChanges() ?? [];
      if (!changes.length) {
        return workspaceSeqRef.current;
      }
      let nextWorkspaceSeq = workspaceSeqRef.current;
      for (const change of changes) {
        const result = await persistChange(change);
        nextWorkspaceSeq = result.workspace_seq;
        if (result.etag) {
          etagsRef.current.set(result.node_id, result.etag);
        } else {
          etagsRef.current.delete(result.node_id);
        }
        workspace?.commitChange(change);
      }
      workspaceSeqRef.current = nextWorkspaceSeq;
      setDirty((workspace?.getChanges().length ?? 0) > 0);
      setSkill(await getSkill(id));
      if (!options?.silent) {
        toast.add({ type: "success", title: "工作区已保存" });
      }
      return nextWorkspaceSeq;
    })();
    saveRef.current = pending;
    try {
      return await pending;
    } finally {
      if (saveRef.current === pending) saveRef.current = null;
    }
  }

  function etag(nodeId: string): string {
    const value = etagsRef.current.get(nodeId);
    if (!value) {
      throw new Error(`文件 ${nodeId} 已变化，请刷新后重试`);
    }
    return value;
  }

  function persistChange(change: FileChange): Promise<SkillNodeMutationResult> {
    switch (change.action) {
      case ChangeAction.CREATE:
        return createSkillNode(id, {
          id: change.id,
          parent_id: change.parent_id,
          name: change.name,
          type: change.type,
          ...(change.content === undefined ? {} : { content: change.content }),
        });
      case ChangeAction.UPDATE:
        return updateSkillFileContent(id, change.id, { base_etag: etag(change.id), content: change.content });
      case ChangeAction.RENAME:
        return renameSkillNode(id, change.id, { base_etag: etag(change.id), name: change.name });
      case ChangeAction.MOVE:
        return moveSkillNode(id, change.id, { base_etag: etag(change.id), parent_id: change.parent_id });
      case ChangeAction.DELETE:
        return deleteSkillNode(id, change.id, { base_etag: etag(change.id) });
    }
    const unsupported: never = change;
    throw new Error(`不支持的文件变更：${JSON.stringify(unsupported)}`);
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  function chooseArchive() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,application/zip,application/x-zip-compressed";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      void run(async () => {
        if (dirty) {
          throw new Error("请先保存当前工作区修改，再导入 ZIP");
        }
        const clientRef = randomId();
        const plan = await prepareSkillUpload(id, {
          client_ref: clientRef,
          purpose: "skill-archive",
          filename: file.name,
          media_type: file.type || "application/zip",
          size_bytes: file.size,
        });
        const upload = await authFetch(plan.upload_url, {
          method: "PUT",
          headers: { "Content-Type": file.type || "application/zip" },
          body: file,
        });
        if (!upload.ok) throw new Error(`upload failed: ${upload.status}`);
        const result = await importSkillArchive(id, {
          client_ref: clientRef,
          upload_session_id: plan.upload_session_id,
          base_workspace_seq: workspaceSeqRef.current,
        });
        await load();
        toast.add({ type: "success", title: `已导入 ${result.imported_files} 个文件` });
      });
    };
    input.click();
  }

  function chooseAttachment() {
    const input = document.createElement("input");
    input.type = "file";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      void run(async () => {
        if (dirty) {
          throw new Error("请先保存当前工作区修改，再上传附件");
        }
        const nodeId = randomId().replaceAll("-", "");
        const plan = await prepareSkillUpload(id, {
          client_ref: nodeId,
          purpose: "skill-attachment",
          filename: file.name,
          media_type: file.type || "application/octet-stream",
          size_bytes: file.size,
        });
        const upload = await authFetch(plan.upload_url, {
          method: "PUT",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file,
        });
        if (!upload.ok) throw new Error(`upload failed: ${upload.status}`);
        await attachSkillAsset(id, {
          id: nodeId,
          client_ref: nodeId,
          parent_id: null,
          name: file.name,
          upload_session_id: plan.upload_session_id,
        });
        await load();
        toast.add({ type: "success", title: `已上传附件 ${file.name}` });
      });
    };
    input.click();
  }

  function stateBadge() {
    if (skill?.status !== "published") {
      return <Badge variant="secondary">草稿</Badge>;
    }
    if (skill.has_unpublished_changes || dirty) {
      return <Badge variant="secondary">有未发布修改</Badge>;
    }
    return <Badge>已发布</Badge>;
  }

  const skillMdId = tree?.find((node) => node.type === "file" && node.name === "SKILL.md")?.id;

  return (
    <Page className="min-h-0 flex-1 overflow-hidden">
      <PageHeader className="shrink-0">
        <PageHeaderContent>
          <div className="flex items-center gap-3">
            <Button variant="ghost" size="sm" onClick={() => navigate("..")}>
              返回
            </Button>
            <PageTitle>{skill?.name ?? "技能工作区"}</PageTitle>
            {stateBadge()}
          </div>
          <PageDescription>编辑文件树并保存；只有点击发布后，会话运行时才会读取新的完整快照。</PageDescription>
        </PageHeaderContent>
        <PageActions>
          <Button variant="outline" disabled={busy} onClick={chooseArchive}>
            <UploadIcon className="size-4" />
            导入 ZIP
          </Button>
          <Button variant="outline" disabled={busy} onClick={chooseAttachment}>
            <UploadIcon className="size-4" />
            上传附件
          </Button>
          <Button
            variant="outline"
            disabled={busy || !dirty}
            onClick={() =>
              void run(async () => {
                await save();
              })
            }
          >
            保存
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await save({ silent: true });
                notifyValidationResult(await validateSkill(id));
              })
            }
          >
            验证
          </Button>
          <Button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const seq = await save();
                const result = await publishSkill(id, { base_workspace_seq: seq });
                setSkill(result.skill);
                if (!result.validation.ok) {
                  notifyValidationResult(result.validation);
                  return;
                }
                toast.add({ type: "success", title: "技能已发布" });
              })
            }
          >
            发布
          </Button>
        </PageActions>
      </PageHeader>

      {error && (
        <Alert variant="destructive" className="shrink-0">
          <AlertTitle>操作失败</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {!tree ? (
        <Skeleton className="min-h-0 flex-1" />
      ) : (
        <div className="min-h-0 flex-1 overflow-hidden">
          <FileWorkspace
            ref={workspaceRef}
            value={tree}
            defaultSelectedFileId={skillMdId}
            onLoadContent={handleLoadContent}
            onChange={handleWorkspaceChange}
            height="100%"
            codeEditorProps={{
              onSave: () =>
                void run(async () => {
                  await save();
                }),
            }}
          />
        </div>
      )}
    </Page>
  );
}
