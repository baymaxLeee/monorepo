import { authJson, authRequest, sessionSchema } from "@repo/runtime-local/auth";
import { nativeLogin } from "@repo/runtime-local/native-login";

import { openBrowser } from "../utils/open-browser.ts";

export function platformLogin(origin: string, signal: AbortSignal) {
  const native = nativeLogin(origin, signal);
  let script = false;
  let cookie: string | undefined;
  function authorize(url: string) {
    process.stderr.write("请在本机浏览器确认 Baymax 登录。若未自动打开，请访问\n" + url + "\n");
    openBrowser(url);
  }
  async function authenticate(interactive = false, body?: string, rejectedToken?: string) {
    let session;
    if (body || script) {
      script = true;
      const response = await authRequest(origin + "/api/iam-server/" + (body ? "login" : "refresh"), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        headers: body ? { "Content-Type": "application/json" } : { Origin: origin, ...(cookie && { Cookie: cookie }) },
        body,
      });
      if (!response.ok) throw new Error("平台登录失败，请检查账号或重新登录");
      session = sessionSchema.parse(await authJson(response));
      cookie = response.headers
        .getSetCookie()
        .find((value) => /;\s*HttpOnly(?:;|$)/i.test(value))
        ?.split(";")[0];
    } else {
      session = await native.authenticate(interactive ? authorize : undefined, rejectedToken);
    }
    const { accessToken, expiresAt, user } = session;
    if (user.activeWorkspace?.status !== "active") throw new Error("请在网页选择有效团队后重新运行 baymax login");
    if (Date.parse(expiresAt) <= Date.now()) throw new Error("登录凭据已过期");
    return { origin, accessToken, expiresAt };
  }
  return { authenticate, logout: native.logout };
}
