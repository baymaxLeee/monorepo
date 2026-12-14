import { sessionSchema } from "@repo/runtime-local/auth";
export function platformLogin(origin: string, signal: AbortSignal) {
  const cookies = new Map<string, string>();
  return async function authenticate(body?: string) {
    const response = await fetch(origin + "/api/iam-server/" + (body ? "login" : "refresh"), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: body ? { "Content-Type": "application/json" } : { Cookie: [...cookies.values()].join("; ") },
      body,
    });
    if (!response.ok) throw new Error("平台登录失败，请检查账号或重新登录");
    for (const item of response.headers.getSetCookie()) {
      const pair = item.split(";")[0]!;
      cookies.set(pair.split("=")[0]!, pair);
    }
    const { accessToken, expiresAt } = sessionSchema.parse(await response.json());
    const remaining = Date.parse(expiresAt) - Date.now();
    if (remaining <= 0) throw new Error("登录凭据已过期");
    return { login: { origin, accessToken, expiresAt }, remaining };
  };
}
