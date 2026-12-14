import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from "@repo/design-system";
import { getDesktopBridge } from "@repo/shared/desktop";
import { usePlatformStore } from "@repo/shared/platform";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";

import { authorizeClient } from "../auth/session";
import { activeMemberships } from "../onboarding";
import { Component as Login } from "./login";
import { Component as SelectWorkspace } from "./select-workspace";

export function nativeRequest(params: URLSearchParams) {
  const redirect = params.get("redirect_uri") ?? "";
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/auth\/callback$/.exec(redirect)?.[1];
  const challenge = params.get("code_challenge") ?? "";
  const state = params.get("state") ?? "";
  if (
    params.size !== 6 ||
    params.get("client_id") !== "baymax" ||
    params.get("response_type") !== "code" ||
    params.get("code_challenge_method") !== "S256" ||
    !port ||
    Number(port) < 1024 ||
    Number(port) > 65535 ||
    ![challenge, state].every((v) => /^[\w-]{43}$/.test(v))
  )
    return;
  return {
    challenge,
    redirect,
    callback: (code?: string) => {
      const query = new URLSearchParams({ state });
      if (code) query.set("code", code);
      else query.set("error", "access_denied");
      return redirect + "?" + query;
    },
  };
}

export function Component() {
  const [params] = useSearchParams();
  const [pending, setPending] = useState(false);
  const user = usePlatformStore((state) => state.user);
  const request = nativeRequest(params);
  if (!request || window.top !== window.self || getDesktopBridge())
    return <main className="p-6">登录链接无效，请从 Baymax 重新发起登录。</main>;
  if (!user) return <Login stayOnPage />;
  if (!user.activeWorkspace && activeMemberships(user).length) return <SelectWorkspace stayOnPage />;
  const workspace = user.activeWorkspace;
  return (
    <main className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>允许 Baymax 登录？</CardTitle>
          <CardDescription>
            {workspace
              ? "仅在你刚从这台电脑发起登录时允许。桌面应用和 CLI 将共用本机登录凭据，并以你的身份访问下方团队。"
              : "当前账号没有可用团队，请先加入团队。"}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="wrap-anywhere text-sm">
            {user.account} · {workspace?.workspaceName}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={pending} onClick={() => window.location.replace(request.callback())}>
              取消
            </Button>
            {!workspace && (
              <a className="text-sm underline" href="/pending" target="_blank" rel="noopener noreferrer">
                加入团队后刷新此页
              </a>
            )}
            {workspace && (
              <Button
                disabled={pending}
                onClick={async () => {
                  setPending(true);
                  try {
                    const code = await authorizeClient(
                      user.id,
                      workspace.workspaceId,
                      request.challenge,
                      request.redirect,
                    );
                    window.location.replace(request.callback(code));
                  } catch {
                    setPending(false);
                  }
                }}
              >
                {pending ? "正在授权…" : "允许登录"}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </main>
  );
}
