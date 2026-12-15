import { sessionScope, type Session } from "@repo/runtime-local/auth";
import { nativeLogin } from "@repo/runtime-local/native-login";

import { openBrowser } from "../utils/open-browser.ts";

export type CliLogin = Pick<Session, "accessToken" | "expiresAt"> & { expectedScope: string };

export function platformLogin(origin: string, signal: AbortSignal, connect?: (login: CliLogin) => Promise<void>) {
  const native = nativeLogin(
    origin,
    signal,
    connect && (({ accessToken, expiresAt }, expectedScope) => connect({ accessToken, expiresAt, expectedScope })),
  );
  function authorize(url: string) {
    process.stderr.write("请在本机浏览器确认 Comer 登录。若未自动打开，请访问\n" + url + "\n");
    openBrowser(url);
  }
  async function authenticate(interactive = false, rejectedToken?: string) {
    const { accessToken, expiresAt, user } = await native.authenticate(
      interactive ? authorize : undefined,
      rejectedToken,
    );
    const expectedScope = sessionScope(origin, user);
    if (!expectedScope) throw new Error("请在网页选择有效团队后重新登录");
    return { accessToken, expiresAt, expectedScope };
  }
  return { authenticate, logout: native.logout };
}
