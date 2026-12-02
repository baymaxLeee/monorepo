import { zodResolver } from "@hookform/resolvers/zod";
import { type App, createApp, deleteApp, updateApp } from "@repo/api/admin";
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
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { z } from "zod";

import { adminQueries, adminQueryKeys } from "../../queries/admin";

const appSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1, "请输入标识")
    .max(64)
    .regex(/^[a-z0-9-]+$/, "仅小写字母、数字、连字符"),
  title: z.string().trim().min(1, "请输入名称").max(120),
  base_path: z.string().trim().min(1, "请输入路径").max(200),
  remote_name: z.string().trim().min(1, "请输入 remote 名").max(120),
  expose_key: z.string().trim().min(1).max(120),
  entry: z.string().trim().max(500),
  requires_admin: z.boolean(),
  is_enabled: z.boolean(),
  sort_order: z.coerce.number().int().min(0),
});

type AppValues = z.infer<typeof appSchema>;

const defaults: AppValues = {
  id: "",
  title: "",
  base_path: "/platform/",
  remote_name: "",
  expose_key: "./routes",
  entry: "",
  requires_admin: true,
  is_enabled: true,
  sort_order: 0,
};

export function AppsRegistryPage() {
  const [editing, setEditing] = useState<App | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const queryClient = useQueryClient();
  const appsQuery = useQuery(adminQueries.apps());
  const apps = appsQuery.data;
  const refreshApps = () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.apps });
  const createMutation = useMutation({ mutationFn: (values: AppValues) => createApp(values), onSuccess: refreshApps });
  const updateMutation = useMutation({
    mutationFn: ({ id, values }: { id: string; values: Parameters<typeof updateApp>[1] }) => updateApp(id, values),
    onSuccess: refreshApps,
  });
  const deleteMutation = useMutation({ mutationFn: (id: string) => deleteApp(id), onSuccess: refreshApps });
  const form = useForm<AppValues>({
    resolver: zodResolver(appSchema as never),
    defaultValues: defaults,
  });

  function openCreate() {
    setEditing(null);
    form.reset(defaults);
    setCreateOpen(true);
  }

  function openEdit(app: App) {
    setCreateOpen(false);
    setEditing(app);
    form.reset({
      id: app.id,
      title: app.title,
      base_path: app.base_path,
      remote_name: app.remote_name,
      expose_key: app.expose_key,
      entry: app.entry,
      requires_admin: app.requires_admin,
      is_enabled: app.is_enabled,
      sort_order: app.sort_order,
    });
  }

  async function save(values: AppValues) {
    try {
      if (editing) {
        await updateMutation.mutateAsync({
          id: editing.id,
          values: {
            title: values.title,
            base_path: values.base_path,
            remote_name: values.remote_name,
            expose_key: values.expose_key,
            entry: values.entry,
            requires_admin: values.requires_admin,
            is_enabled: values.is_enabled,
            sort_order: values.sort_order,
          },
        });
        toast.add({ type: "success", title: "应用已更新" });
        setEditing(null);
      } else {
        await createMutation.mutateAsync(values);
        toast.add({ type: "success", title: "应用已创建" });
        setCreateOpen(false);
      }
      form.reset(defaults);
    } catch {}
  }

  async function patch(app: App, values: Partial<App>) {
    try {
      await updateMutation.mutateAsync({ id: app.id, values });
    } catch {}
  }

  async function remove(app: App) {
    if (!window.confirm(`确认删除应用「${app.title}」？`)) {
      return;
    }
    try {
      await deleteMutation.mutateAsync(app.id);
      toast.add({ type: "success", title: "应用已删除" });
    } catch {}
  }

  return (
    <Page>
      <PageHeader>
        <PageHeaderContent>
          <PageTitle>应用入口管理</PageTitle>
          <PageDescription>
            配置平台可挂载的微前端入口。「对普通用户开放」关闭时该应用仅管理员可见；路由配置在刷新页面后生效。
          </PageDescription>
        </PageHeaderContent>
        <PageActions>
          <Button variant="outline" onClick={() => appsQuery.refetch()} disabled={appsQuery.isFetching}>
            刷新
          </Button>
          <Button onClick={openCreate}>新建应用</Button>
        </PageActions>
      </PageHeader>

      {appsQuery.error && (
        <Alert variant="destructive">
          <AlertTitle>请求失败</AlertTitle>
          <AlertDescription>{getErrorMessage(appsQuery.error)}</AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>全部应用</CardTitle>
          <CardDescription>
            {appsQuery.isPending ? "加载中…" : apps ? `共 ${apps.length} 个` : "暂无数据"}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {appsQuery.isPending ? (
            <div className="space-y-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : apps && apps.length > 0 ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>名称</TableHead>
                  <TableHead>标识 / 路径</TableHead>
                  <TableHead>Remote</TableHead>
                  <TableHead className="text-center">对普通用户开放</TableHead>
                  <TableHead className="text-center">启用</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {apps.map((app) => (
                  <TableRow key={app.id}>
                    <TableCell className="font-medium">{app.title}</TableCell>
                    <TableCell className="text-muted-foreground">
                      <div>{app.id}</div>
                      <div className="text-xs">{app.base_path}</div>
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary">{app.remote_name}</Badge>
                    </TableCell>
                    <TableCell className="text-center">
                      <Switch
                        aria-label={`${app.title}：对普通用户开放`}
                        checked={!app.requires_admin}
                        onCheckedChange={(open) => patch(app, { requires_admin: !open })}
                      />
                    </TableCell>
                    <TableCell className="text-center">
                      <Switch
                        aria-label={`${app.title}：启用`}
                        checked={app.is_enabled}
                        onCheckedChange={(v) => patch(app, { is_enabled: v })}
                      />
                    </TableCell>
                    <TableCell className="space-x-1 text-right">
                      <Button variant="link" size="sm" onClick={() => openEdit(app)}>
                        编辑
                      </Button>
                      <Button variant="link" size="sm" onClick={() => remove(app)}>
                        删除
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <Muted>列表为空，可点击「新建应用」添加。</Muted>
          )}
        </CardContent>
      </Card>

      <AppFormDialog
        open={createOpen || Boolean(editing)}
        title={editing ? "编辑应用" : "新建应用"}
        editing={Boolean(editing)}
        form={form}
        onOpenChange={(open) => {
          if (!open) {
            setCreateOpen(false);
            setEditing(null);
            form.reset(defaults);
          }
        }}
        onSubmit={save}
      />
    </Page>
  );
}

function AppFormDialog({
  editing,
  form,
  onOpenChange,
  onSubmit,
  open,
  title,
}: {
  editing: boolean;
  form: ReturnType<typeof useForm<AppValues>>;
  onOpenChange: (open: boolean) => void;
  onSubmit: (values: AppValues) => void;
  open: boolean;
  title: string;
}) {
  const textField = (name: keyof AppValues, label: string, opts: { disabled?: boolean; placeholder?: string } = {}) => (
    <Controller
      control={form.control}
      name={name}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={field.name}>{label}</FieldLabel>
          <Input
            id={field.name}
            aria-invalid={fieldState.invalid}
            {...field}
            value={String(field.value ?? "")}
            disabled={opts.disabled}
            placeholder={opts.placeholder}
          />
          <FieldError errors={[form.formState.errors[name]]} />
        </Field>
      )}
    />
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>维护微前端入口的挂载信息与可见性。</DialogDescription>
        </DialogHeader>
        <div>
          <form id="app-registry-form" onSubmit={form.handleSubmit(onSubmit)}>
            <FieldGroup>
              {textField("id", "标识（slug）", {
                disabled: editing,
                placeholder: "admin",
              })}
              {textField("title", "名称", { placeholder: "后台管理" })}
              {textField("base_path", "挂载路径", {
                placeholder: "/platform/admin",
              })}
              {textField("remote_name", "Remote 名", {
                placeholder: "mfe_admin",
              })}
              {textField("expose_key", "Expose Key", {
                placeholder: "./routes",
              })}
              {textField("entry", "Manifest 入口 URL", {
                placeholder: "/mfe-admin/mf-manifest.json",
              })}
              {textField("sort_order", "排序")}
              <Controller
                control={form.control}
                name="requires_admin"
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={field.name} className="flex items-center gap-2">
                      <Switch
                        id={field.name}
                        name={field.name}
                        aria-invalid={fieldState.invalid}
                        checked={!field.value}
                        onCheckedChange={(open) => field.onChange(!open)}
                      />
                      对普通用户开放
                    </FieldLabel>
                  </Field>
                )}
              />
              <Controller
                control={form.control}
                name="is_enabled"
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={field.name} className="flex items-center gap-2">
                      <Switch
                        id={field.name}
                        name={field.name}
                        aria-invalid={fieldState.invalid}
                        checked={field.value}
                        onCheckedChange={field.onChange}
                      />
                      启用
                    </FieldLabel>
                  </Field>
                )}
              />
            </FieldGroup>
          </form>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" form="app-registry-form" disabled={form.formState.isSubmitting}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default AppsRegistryPage;
