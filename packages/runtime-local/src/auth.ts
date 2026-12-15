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
type Session = z.infer<typeof sessionSchema>;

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
  private generation = 0;
  private changes: Promise<void> = Promise.resolve();
  private refreshPromise: Promise<Session> | null = null;
  constructor(
    readonly origin: string,
    private readonly onScope: (
      scope: string | null,
      credentials?: { accessToken: string; expiresAt: string },
    ) => Promise<void>,
    private readonly request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ) {}
  identity() {
    return this.scope;
  }
  private change(scope: string | null, generation: number, credentials?: { accessToken: string; expiresAt: string }) {
    const operation = this.changes
      .catch(() => undefined)
      .then(async () => {
        if (generation !== this.generation) throw new Error("登录身份已改变");
        if (this.scope !== scope || (scope && credentials)) {
          await this.onScope(scope, credentials);
          this.scope = scope;
        }
      });
    this.changes = operation;
    return operation;
  }
  private async accept(token: string, expires: string, user: z.infer<typeof userSchema>, generation: number) {
    if (generation !== this.generation) throw new Error("登录身份已改变");
    const scope = sessionScope(this.origin, user);
    await this.change(scope, generation, { accessToken: token, expiresAt: expires });
    if (generation !== this.generation) throw new Error("登录身份已改变");
    this.token = token;
    this.expires = Date.parse(expires);
  }
  async bind(token: string, expires: string) {
    if (this.valid() && token === this.token && Date.parse(expires) === this.expires) return;
    const generation = ++this.generation;
    const response = await authRequest(
      `${this.origin}/api/iam-server/me`,
      {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      },
      this.request,
    );
    if (!response.ok) {
      if (generation === this.generation) await this.clear();
      if (response.status === 401) throw new AccessTokenRejected();
      throw new Error("本地登录身份验证失败，请重新登录");
    }
    await this.accept(token, expires, userSchema.parse(await authJson(response)), generation);
  }
  async refresh(load: (rejectedToken?: string) => Promise<Session>, replace = false) {
    if (!replace && this.refreshPromise) return this.refreshPromise;
    const generation = replace ? ++this.generation : this.generation;
    const operation = load().then((session) =>
      withAccessRecovery(
        session,
        async (next) => {
          await this.accept(next.accessToken, next.expiresAt, next.user, generation);
          return next;
        },
        replace
          ? undefined
          : async ({ accessToken: token }) => {
              if (generation !== this.generation) throw new Error("登录身份已改变");
              this.reject(token);
              return load(token);
            },
      ),
    );
    this.refreshPromise = operation;
    void operation
      .finally(() => {
        if (this.refreshPromise === operation) this.refreshPromise = null;
      })
      .catch(() => undefined);
    return operation;
  }
  async clear() {
    const generation = ++this.generation;
    this.token = null;
    this.expires = 0;
    this.refreshPromise = null;
    await this.change(null, generation);
  }
  reject(token: string) {
    if (this.token === token) this.expires = 0;
  }
  get expiresAt() {
    return this.expires;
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
    const scope = this.scope;
    if (this.expires <= Date.now()) throw new Error("登录已过期，请重新登录");
    if (this.scope !== scope || !this.token) throw new Error("登录身份已改变");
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
