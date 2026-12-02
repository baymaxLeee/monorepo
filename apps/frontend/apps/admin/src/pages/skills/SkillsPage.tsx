import { zodResolver } from "@hookform/resolvers/zod";
import { createSkill, deleteSkill, type SkillSummary } from "@repo/api/admin";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  Input,
  Muted,
  Page,
  PageActions,
  PageDescription,
  PageHeader,
  PageHeaderContent,
  PageTitle,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  toast,
} from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { useNavigate } from "react-router-dom";
import { z } from "zod";

import { adminQueries, adminQueryKeys } from "../../queries/admin";

const schema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "请输入名称")
    .max(64)
    .regex(/^[a-z](?:[a-z0-9]|-(?=[a-z0-9]))*[a-z0-9]$|^[a-z]$/, "请使用 kebab-case"),
  description: z.string().trim().min(1, "请输入使用场景").max(1024),
});

type Values = z.infer<typeof schema>;

function SkillState({ skill }: { skill: SkillSummary }) {
  if (skill.status !== "published") {
    return <Badge variant="secondary">草稿</Badge>;
  }
  return (
    <div className="flex gap-2">
      <Badge>已发布</Badge>
      {skill.has_unpublished_changes && <Badge variant="secondary">有未发布修改</Badge>}
    </div>
  );
}

export function SkillsPage() {
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const queryClient = useQueryClient();
  const skillsQuery = useQuery(adminQueries.skills());
  const skills = skillsQuery.data;
  const refreshSkills = () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.skills });
  const createMutation = useMutation({
    mutationFn: (values: Values) => createSkill(values),
    onSuccess: refreshSkills,
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteSkill(id),
    onSuccess: refreshSkills,
  });
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { name: "", description: "" },
  });

  async function create(values: Values) {
    try {
      const skill = await createMutation.mutateAsync(values);
      toast.add({ type: "success", title: "技能工作区已创建" });
      setCreateOpen(false);
      form.reset();
      navigate(skill.id);
    } catch {}
  }

  async function remove(skill: SkillSummary) {
    if (!window.confirm(`确认删除「${skill.name}」及其文件树？`)) {
      return;
    }
    try {
      await deleteMutation.mutateAsync(skill.id);
      toast.add({ type: "success", title: "技能已删除" });
    } catch {}
  }

  return (
    <Page>
      <PageHeader>
        <PageHeaderContent>
          <PageTitle>技能管理</PageTitle>
          <PageDescription>
            Skill 是包含 SKILL.md、参考资料、模板和脚本的文件工作区；发布后可被工作区内的会话复用。
          </PageDescription>
        </PageHeaderContent>
        <PageActions>
          <Button variant="outline" onClick={() => skillsQuery.refetch()} disabled={skillsQuery.isFetching}>
            刷新
          </Button>
          <Button onClick={() => setCreateOpen(true)}>新建技能</Button>
        </PageActions>
      </PageHeader>

      {skillsQuery.error && (
        <Alert variant="destructive">
          <AlertTitle>请求失败</AlertTitle>
          <AlertDescription>{getErrorMessage(skillsQuery.error)}</AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>全部技能</CardTitle>
          <CardDescription>{skills ? `共 ${skills.length} 条` : "加载中…"}</CardDescription>
        </CardHeader>
        <CardContent>
          {skillsQuery.isPending ? (
            <div className="space-y-3">
              <Skeleton className="h-10" />
              <Skeleton className="h-10" />
            </div>
          ) : skills?.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>名称</TableHead>
                  <TableHead>描述</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>更新时间</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {skills.map((skill) => (
                  <TableRow key={skill.id}>
                    <TableCell className="font-mono text-xs">{skill.name}</TableCell>
                    <TableCell className="max-w-md truncate text-muted-foreground">{skill.description}</TableCell>
                    <TableCell>
                      <SkillState skill={skill} />
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {new Date(skill.updated_at).toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button variant="link" size="sm" onClick={() => navigate(skill.id)}>
                        打开
                      </Button>
                      <Button variant="link" size="sm" onClick={() => void remove(skill)}>
                        删除
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <Muted>暂无技能。</Muted>
          )}
        </CardContent>
      </Card>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>新建技能</DialogTitle>
            <DialogDescription>创建后进入文件工作区，系统会生成标准 SKILL.md。</DialogDescription>
          </DialogHeader>
          <div>
            <form id="create-skill" onSubmit={form.handleSubmit(create)}>
              <FieldGroup>
                <Controller
                  control={form.control}
                  name="name"
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor={field.name}>名称</FieldLabel>
                      <Input
                        id={field.name}
                        aria-invalid={fieldState.invalid}
                        placeholder="product-launch"
                        {...field}
                      />
                      <FieldError errors={[form.formState.errors.name]} />
                    </Field>
                  )}
                />
                <Controller
                  control={form.control}
                  name="description"
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor={field.name}>描述（做什么、何时使用）</FieldLabel>
                      <Textarea id={field.name} aria-invalid={fieldState.invalid} rows={3} {...field} />
                      <FieldError errors={[form.formState.errors.description]} />
                    </Field>
                  )}
                />
              </FieldGroup>
            </form>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button type="submit" form="create-skill" disabled={form.formState.isSubmitting}>
              创建
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Page>
  );
}
