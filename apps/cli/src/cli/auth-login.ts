import { nativeLogin } from "@repo/runtime-local/native-login";

import { openBrowser } from "../utils/open-browser.ts";

export function platformLogin(origin: string, signal: AbortSignal) {
  const native = nativeLogin(origin, signal);
  function authorize(url: string) {
    process.stderr.write("请在本机浏览器确认 Comer 登录。若未自动打开，请访问\n" + url + "\n");
    openBrowser(url);
  }
  async function authenticate(interactive = false, rejectedToken?: string) {
    const { accessToken, expiresAt } = await native.authenticate(interactive ? authorize : undefined, rejectedToken);
    return { origin, accessToken, expiresAt };
  }
  return { authenticate, logout: native.logout };
}
