import {
  assignUserRole,
  listPlatformRoles,
  listUserPlatformRoles,
  type PlatformRole,
  removeUserRole,
} from "@repo/api/iam";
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
  Field,
  FieldLabel,
  Input,
  Muted,
  Page,
  PageDescription,
  PageHeader,
  PageHeaderContent,
  PageTitle,
  toast,
} from "@repo/design-system";
import { useEffect, useRef, useState } from "react";

import { useAdminIdentity } from "../../identity";

const SUPER_ADMIN = "super_admin";
type RoleTarget = { userId: string; roles: PlatformRole[] };

export function PlatformRolesPage() {
  const { isSuperAdmin } = useAdminIdentity();
  const [allRoles, setAllRoles] = useState<PlatformRole[]>([]);
  const [userId, setUserId] = useState("");
  const [target, setTarget] = useState<RoleTarget | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const operationRef = useRef(0);

  useEffect(() => {
    if (!isSuperAdmin) {
      return;
    }
    listPlatformRoles()
      .then(setAllRoles)
      .catch(() => {
        /* best-effort; needed to resolve the super_admin role id */
      });
  }, [isSuperAdmin]);

  if (!isSuperAdmin) {
    return (
      <Page>
        <PageHeader>
          <PageHeaderContent>
            <PageTitle>平台角色</PageTitle>
            <PageDescription>授予或撤销平台级 super_admin。</PageDescription>
          </PageHeaderContent>
        </PageHeader>
        <Alert>
          <AlertTitle>无权访问</AlertTitle>
          <AlertDescription>平台角色管理仅对 super_admin 开放。</AlertDescription>
        </Alert>
      </Page>
    );
  }

  const superRole = allRoles.find((r) => r.name === SUPER_ADMIN);
  const hasSuper = target?.roles.some((r) => r.name === SUPER_ADMIN) ?? false;

  async function query() {
    const id = userId.trim();
    if (!id) {
      toast.add({ type: "error", title: "请输入用户 ID" });
      return;
    }
    const operation = ++operationRef.current;
    setBusy(false);
    setLoading(true);
    try {
      const roles = await listUserPlatformRoles(id);
      if (operation === operationRef.current) setTarget({ userId: id, roles });
    } catch {
      if (operation === operationRef.current) setTarget(null);
    } finally {
      if (operation === operationRef.current) setLoading(false);
    }
  }

  async function toggleSuper() {
    if (!target || !superRole) {
      return;
    }
    const operationTarget = target;
    const operation = ++operationRef.current;
    setBusy(true);
    try {
      if (hasSuper) {
        await removeUserRole(operationTarget.userId, superRole.id);
        toast.add({ type: "success", title: "已撤销 super_admin" });
      } else {
        await assignUserRole(operationTarget.userId, { roleId: superRole.id });
        toast.add({ type: "success", title: "已授予 super_admin" });
      }
      const roles = await listUserPlatformRoles(operationTarget.userId);
      if (operation === operationRef.current) {
        setTarget({ userId: operationTarget.userId, roles });
      }
    } catch {
    } finally {
      if (operation === operationRef.current) setBusy(false);
    }
  }

  return (
    <Page>
      <PageHeader>
        <PageHeaderContent>
          <PageTitle>平台角色</PageTitle>
          <PageDescription>按用户 ID 授予或撤销平台级 super_admin（不能撤销最后一个）。</PageDescription>
        </PageHeaderContent>
      </PageHeader>

      <Card>
        <CardHeader>
          <CardTitle>查询用户角色</CardTitle>
          <CardDescription>用户 ID 可在「成员管理」列表中获取。</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-end gap-3">
            <Field className="flex-1">
              <FieldLabel htmlFor="platform-role-user-id">用户 ID</FieldLabel>
              <Input
                id="platform-role-user-id"
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && query()}
              />
            </Field>
            <Button type="button" onClick={query} disabled={loading}>
              查询
            </Button>
          </div>

          {target && (
            <div className="space-y-3 border-t pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm text-muted-foreground">当前角色：</span>
                {target.roles.length > 0 ? (
                  target.roles.map((r) => (
                    <Badge key={r.id} variant="outline">
                      {r.name}
                    </Badge>
                  ))
                ) : (
                  <Muted>无平台角色</Muted>
                )}
              </div>
              <Button
                type="button"
                variant={hasSuper ? "destructive" : "default"}
                onClick={toggleSuper}
                disabled={busy || loading || !superRole}
              >
                {hasSuper ? "撤销 super_admin" : "授予 super_admin"}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </Page>
  );
}

export default PlatformRolesPage;
