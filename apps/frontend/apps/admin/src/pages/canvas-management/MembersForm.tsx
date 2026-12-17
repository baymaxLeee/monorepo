import type { CanvasProjectDetail } from "@repo/api/canvas";
import { type WorkspaceMemberView } from "@repo/api/iam";
import { Button, Card, CardContent, CardHeader, CardTitle, Checkbox } from "@repo/design-system";
import { useState } from "react";

export function MembersForm({
  project,
  directory,
  editable,
  onSave,
  saving,
}: {
  project: CanvasProjectDetail;
  directory: WorkspaceMemberView[];
  editable: boolean;
  onSave: (ids: string[]) => void;
  saving: boolean;
}) {
  const [draft, setDraft] = useState<string[]>();
  const memberIds = draft ?? project.member_user_ids;

  const candidates = [
    ...directory.map((member) => ({ id: member.userId, name: member.displayName || member.account })),
    ...project.member_user_ids
      .filter((memberId) => !directory.some((entry) => entry.userId === memberId))
      .map((memberId) => ({ id: memberId, name: memberId })),
  ];

  return (
    <Card>
      <CardHeader>
        <CardTitle>项目成员</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          项目成员均可参与创作；创建者固定保留，工作空间管理员可以调整成员。
        </p>
        <div className="space-y-2">
          {candidates.map((member) => {
            const owner = member.id === project.created_by;
            return (
              <label key={member.id} className="flex items-center gap-3 text-sm">
                <Checkbox
                  checked={owner || memberIds.includes(member.id)}
                  disabled={!editable || owner || saving}
                  onCheckedChange={(checked) =>
                    setDraft(
                      checked ? [...new Set([...memberIds, member.id])] : memberIds.filter((id) => id !== member.id),
                    )
                  }
                />
                {member.name} {owner ? "（创建者）" : ""}
              </label>
            );
          })}
        </div>
        {editable ? (
          <Button disabled={saving} onClick={() => onSave([...new Set([...memberIds, project.created_by])])}>
            保存成员
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">仅工作空间管理员可以调整项目成员。</p>
        )}
      </CardContent>
    </Card>
  );
}
