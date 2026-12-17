import {
  type CanvasAdminUpdateProjectBody,
  canvasDownloadProjectUsage,
  type CanvasProjectDetail,
} from "@repo/api/canvas";
import type { WorkspaceMemberView } from "@repo/api/iam";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, toast } from "@repo/design-system";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { MembersForm } from "./MembersForm";

export function ProjectDetails({
  project,
  members,
  canManageMembers,
  saving,
  onSave,
}: {
  project: CanvasProjectDetail;
  members: WorkspaceMemberView[];
  canManageMembers: boolean;
  saving: boolean;
  onSave: (body: CanvasAdminUpdateProjectBody, success: string, onSuccess?: () => void) => void;
}) {
  const [limitDraft, setLimitDraft] = useState<string>();
  const usageLimit = limitDraft ?? String(project.usage_limit ?? "");
  const download = useMutation({
    mutationFn: () => canvasDownloadProjectUsage(project.project_id),
    onSuccess(result) {
      const link = document.createElement("a");
      link.href = result.download_url;
      link.download = result.file_name;
      link.click();
    },
  });

  function saveUsageLimit() {
    const yuan = usageLimit.trim() === "" ? undefined : Number(usageLimit);
    if (yuan !== undefined && (!Number.isInteger(yuan) || yuan <= 0 || yuan > 1_000_000_000)) {
      toast.add({ type: "error", title: "项目用量限额应为正整数且不超过 10 亿元" });
      return;
    }
    onSave({ name: project.name, member_user_ids: project.member_user_ids, usage_limit: yuan }, "项目额度已保存", () =>
      setLimitDraft(undefined),
    );
  }

  return (
    <div className="space-y-6">
      <MembersForm
        key={JSON.stringify(project.member_user_ids)}
        project={project}
        directory={members}
        editable={canManageMembers}
        saving={saving}
        onSave={(ids) =>
          onSave({ name: project.name, member_user_ids: ids, usage_limit: project.usage_limit }, "项目成员已保存")
        }
      />
      <Card>
        <CardHeader>
          <CardTitle>项目用量</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">当前已用金额：{(project.used_amount ?? 0).toFixed(2)} 元</p>
          {canManageMembers ? (
            <div className="flex max-w-md items-end gap-3">
              <label className="grid flex-1 gap-2 text-sm">
                项目总金额限额（元，留空表示不限制）
                <Input
                  disabled={saving}
                  type="number"
                  min={1}
                  max={1_000_000_000}
                  step={1}
                  value={usageLimit}
                  onChange={(event) => setLimitDraft(event.target.value)}
                />
              </label>
              <Button disabled={saving} onClick={saveUsageLimit}>
                保存额度
              </Button>
            </div>
          ) : null}
          <Button variant="outline" disabled={download.isPending} onClick={() => download.mutate()}>
            {download.isPending ? "正在导出…" : "下载用量明细 XLSX"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
