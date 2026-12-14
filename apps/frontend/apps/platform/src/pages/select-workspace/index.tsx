import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from "@repo/design-system";
import { clearUser as clearObservabilityUser } from "@repo/observability";
import { usePlatformStore } from "@repo/shared/platform";
import { UsersIcon } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useShallow } from "zustand/react/shallow";

import { logout, switchActiveWorkspace } from "../../auth/session";
import { activeMemberships } from "../../onboarding";

function SelectWorkspacePage({ stayOnPage = false }: { stayOnPage?: boolean }) {
  const navigate = useNavigate();
  const { user, setUser } = usePlatformStore(useShallow((state) => ({ user: state.user, setUser: state.setUser })));
  const [switching, setSwitching] = useState<string | null>(null);

  if (!user) {
    return null;
  }
  const workspaces = activeMemberships(user);

  async function handlePick(workspaceId: string) {
    setSwitching(workspaceId);
    try {
      const session = await switchActiveWorkspace({ workspaceId });
      // Persist the rescoped identity before the reload so the shell boots
      // cleanly bound to the chosen workspace.
      setUser(session.user);
      if (!stayOnPage) window.location.assign("/platform/chat");
    } catch {
      setSwitching(null);
    }
  }

  async function handleLogout() {
    await logout();
    setUser(null);
    clearObservabilityUser();
    navigate("/login", { replace: true });
  }

  return (
    <div className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>选择团队</CardTitle>
          <CardDescription>你属于多个团队，请选择要进入的团队。</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <ul className="space-y-2">
            {workspaces.map((m) => (
              <li key={m.workspaceId}>
                <Button
                  type="button"
                  variant="outline"
                  className="h-auto w-full justify-start gap-3 px-3 py-3"
                  disabled={switching !== null}
                  onClick={() => handlePick(m.workspaceId)}
                >
                  <UsersIcon aria-hidden="true" className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-left">{m.workspaceName}</span>
                  {m.role === "workspace_admin" && (
                    <span className="shrink-0 text-xs text-muted-foreground">管理员</span>
                  )}
                  {switching === m.workspaceId && (
                    <span className="shrink-0 text-xs text-muted-foreground">进入中…</span>
                  )}
                </Button>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-end border-t pt-3">
            <Button type="button" variant="ghost" size="sm" onClick={handleLogout}>
              退出登录
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export { SelectWorkspacePage as Component };
