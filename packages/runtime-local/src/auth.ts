import { createHash } from "node:crypto";

import { z } from "zod";

export const userSchema = z
  .object({
    id: z.string(),
    activeWorkspace: z
      .object({ tenantId: z.string(), workspaceId: z.string(), status: z.string() })
      .passthrough()
      .nullable(),
  })
  .passthrough();
export const sessionSchema = z.object({
  accessToken: z.string().min(1),
  expiresAt: z.iso.datetime({ offset: true }),
  user: userSchema,
});
export type Session = z.infer<typeof sessionSchema>;

export function sessionScope(origin: string, user: z.infer<typeof userSchema>) {
  return user.activeWorkspace?.status === "active"
    ? createHash("sha256")
        .update(JSON.stringify([origin, user.id, user.activeWorkspace.tenantId, user.activeWorkspace.workspaceId]))
        .digest("hex")
    : null;
}

// Only temporary transport and service failures can retain a valid grant.
// A denied policy, rejected token or changed identity must never use this path.
export class TransientAuthError extends Error {
  constructor() {
    super("登录服务暂时不可用，请稍后重试");
  }
}

export async function authRequest(
  url: string,
  init: RequestInit,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<Response> {
  let response;
  try {
    response = await request(url, init);
  } catch (error) {
    if (init.signal?.aborted && init.signal.reason?.name !== "TimeoutError") throw error;
    throw new TransientAuthError();
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500) throw new TransientAuthError();
  return response;
}

// Fetch may resolve at the response headers and then fail during body transfer.
export async function authJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError"))
      throw new TransientAuthError();
    throw error;
  }
}

export const refreshWindow = 30_000;

export function scheduleRefresh(deadline: number, run: () => void) {
  let timer: NodeJS.Timeout;
  function schedule() {
    const remaining = deadline - Date.now();
    const wait = Math.max(remaining - refreshWindow, remaining / 2);
    timer = wait > 2 ** 31 - 1 ? setTimeout(schedule, 2 ** 31 - 1) : setTimeout(run, wait);
    timer.unref();
  }
  schedule();
  return () => clearTimeout(timer);
}

export class AccessTokenRejected extends Error {
  constructor() {
    super("平台已拒绝访问令牌，请重新登录");
  }
}

export async function fetchIdentity(
  origin: string,
  token: string,
  signal: AbortSignal,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  const response = await authRequest(
    origin + "/api/iam-server/me",
    { headers: { Authorization: "Bearer " + token }, redirect: "error", signal },
    request,
  );
  if (response.status === 401) throw new AccessTokenRejected();
  if (!response.ok) throw new Error("平台身份验证失败，请重新登录");
  return userSchema.parse(await authJson(response));
}

// Only for authentication and reads. Never replay a submitted turn or a tool.
export async function withAccessRecovery<S, T>(
  current: S,
  read: (session: S) => Promise<T>,
  reload?: (rejected: S) => Promise<S>,
) {
  try {
    return await read(current);
  } catch (error) {
    if (!(error instanceof AccessTokenRejected) || !reload) throw error;
    return read(await reload(current));
  }
}

export class LocalAuth {
  private token: string | null = null;
  private expires = 0;
  private scope: string | null = null;
  constructor(
    readonly origin: string,
    private readonly request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ) {}
  identity() {
    return this.scope;
  }
  async bind(token: string, expires: string, signal?: AbortSignal) {
    if (this.valid() && token === this.token && Date.parse(expires) === this.expires) return;
    this.token = null;
    this.scope = null;
    const timeout = AbortSignal.timeout(15_000);
    const user = await fetchIdentity(
      this.origin,
      token,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
      this.request,
    );
    this.scope = sessionScope(this.origin, user);
    this.token = token;
    this.expires = Date.parse(expires);
  }
  reject(token: string) {
    if (this.token === token) this.expires = 0;
  }
  valid() {
    return !!this.token && !!this.scope && this.expires > Date.now();
  }
  async fetch(path: string, init?: RequestInit) {
    const method = init?.method ?? "GET";
    const permitted =
      (method === "GET" && /^\/api\/ai-gateway-server\/models\/[a-zA-Z0-9_-]{1,32}$/.test(path)) ||
      (method === "POST" &&
        (/^\/api\/ai-gateway-server\/models\/[a-zA-Z0-9_-]{1,32}\/responses$/.test(path) ||
          path === "/api/admin-server/agent-plugins/resolve" ||
          /^\/api\/tools-server\/(?:search|generations(?:\/references|\/cancel)?)$/.test(path))) ||
      (method === "PUT" &&
        /^\/api\/storage-server\/upload-sessions\/[0-9a-f-]+\/content\?expires=\d+&signature=[A-Za-z0-9_-]+$/.test(
          path,
        ));
    if (!permitted) throw new Error("未授权的平台操作");
    if (!this.token || !this.scope) throw new Error("请先登录并选择工作区");
    if (this.expires <= Date.now()) throw new Error("登录已过期，请重新登录");
    init?.signal?.throwIfAborted();
    const signal =
      path.endsWith("/responses") || path === "/api/tools-server/generations"
        ? init?.signal
        : AbortSignal.any([AbortSignal.timeout(5 * 60_000), ...(init?.signal ? [init.signal] : [])]);
    const response = await this.request(`${this.origin}${path}`, {
      ...init,
      redirect: "error",
      cache: "no-store",
      ...(signal ? { signal } : {}),
      headers: { ...Object.fromEntries(new Headers(init?.headers)), Authorization: `Bearer ${this.token}` },
    });
    return response;
  }
}
