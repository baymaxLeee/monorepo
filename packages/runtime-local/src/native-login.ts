import { randomUUID } from "node:crypto";

import {
  AccessTokenRejected,
  authJson,
  authRequest,
  fetchIdentity,
  refreshWindow,
  sessionSchema,
  type Session,
  sessionScope,
  TransientAuthError,
  withAccessRecovery,
} from "./auth";
import { browserGrant } from "./browser-login";
import { credential, credentialStore, type Credential, type LoginRecord } from "./credential-store";

// Adapted from the Apache-2.0 credential manager. See NOTICE.
type Store = Awaited<ReturnType<typeof credentialStore>>;

export class WorkspaceDenied extends Error {
  constructor() {
    super("无法切换到该团队，请检查成员资格");
  }
}

function changed(): never {
  throw new Error("登录身份已变更，请重新登录");
}

export function nativeLogin(
  origin: string,
  signal: AbortSignal,
  verifyWithLocalServer?: (session: Session, expectedScope: string) => Promise<void>,
) {
  let binding: string | undefined;
  let rejected: string | undefined;

  function usable(current: Credential, margin = 0) {
    return current.session.accessToken !== rejected && Date.parse(current.session.expiresAt) > Date.now() + margin;
  }

  const identity = (value: Credential) => value.generation + ":" + sessionScope(origin, value.session.user);
  function assertCurrent(current?: Credential) {
    if (binding && (!current || identity(current) !== binding)) changed();
  }

  const request = (
    method: string,
    { current, body, requestSignal = signal }: { current?: Credential; body?: object; requestSignal?: AbortSignal },
  ) =>
    authRequest(origin + "/api/iam-server/" + method, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]),
      headers: {
        Origin: origin,
        ...(current && { Cookie: current.cookie }),
        ...(body && { "Content-Type": "application/json" }),
        ...(method === "session/active-workspace" &&
          current && { Authorization: "Bearer " + current.session.accessToken }),
      },
      body: body && JSON.stringify(body),
    });

  async function commit(
    store: Store,
    expected: LoginRecord,
    response: Response,
    workspaceId?: string,
    commitSignal = signal,
  ) {
    const current = "session" in expected ? expected : undefined;
    if (response.status === 401 && current) {
      // The gateway can reject the bearer before IAM ever reads the refresh cookie.
      if (workspaceId) {
        const problem = (await authJson(response)) as { title?: string };
        if (problem.title === "invalid_access_token") {
          rejected = current.session.accessToken;
          throw new AccessTokenRejected();
        }
        if (problem.title !== "invalid_refresh_token" && problem.title !== "missing_refresh_token")
          throw new Error("无法验证工作区登录状态");
      }
      if (!(await store.compareAndSave(expected))) changed();
      return;
    }
    if (workspaceId && current && (response.status === 400 || response.status === 403)) {
      await reload(store, current);
      throw new WorkspaceDenied();
    }
    if (!response.ok) throw new Error("平台请求失败，请检查登录状态或团队权限");
    const session = sessionSchema.parse(await authJson(response));
    commitSignal.throwIfAborted();
    const workspace = session.user.activeWorkspace;
    if (workspace?.status !== "active" || Date.parse(session.expiresAt) <= Date.now()) {
      if (!(await store.compareAndSave(expected))) changed();
      throw new Error("请在网页选择有效团队后重新登录");
    }
    if (
      current &&
      (current.session.user.id !== session.user.id ||
        workspace.workspaceId !== (workspaceId ?? current.session.user.activeWorkspace?.workspaceId) ||
        (!workspaceId && workspace.tenantId !== current.session.user.activeWorkspace?.tenantId))
    )
      changed();
    const cookie = response.headers
      .getSetCookie()
      .find((value) => /;\s*HttpOnly(?:;|$)/i.test(value))
      ?.split(";")[0];
    const next = credential.safeParse({
      origin,
      session,
      cookie,
      generation: workspaceId ? randomUUID() : expected.generation,
    });
    if (!next.success) throw new Error("平台未提供有效的续期凭据");
    if (!(await store.compareAndSave(expected, next.data, commitSignal))) changed();
    if (next.data.session.accessToken === rejected) throw new AccessTokenRejected();
    rejected = undefined;
    binding = identity(next.data);
    return next.data;
  }

  async function reload(store: Store, expected: Credential) {
    const latest = await store.load();
    if (!latest || !("session" in latest) || identity(latest) !== identity(expected)) changed();
    return latest;
  }

  async function refresh(store: Store, current: Credential) {
    return commit(store, current, await request("refresh", { current }));
  }

  // Reload under the rotation guard. Another process may already have
  // replaced the rejected token while this caller was waiting.
  async function rotate(store: Store, expected: Credential, workspaceId?: string) {
    return store.rotate(async () => {
      let current = await reload(store, expected);
      const rotated =
        current.cookie !== expected.cookie || current.session.accessToken !== expected.session.accessToken;
      if (!usable(current, rotated ? 0 : refreshWindow)) {
        try {
          const next = await refresh(store, current);
          if (!next) return;
          current = next;
        } catch (error) {
          if (!(error instanceof TransientAuthError)) throw error;
          const latest = await reload(store, current);
          if (workspaceId || !usable(latest)) throw error;
          return latest;
        }
      }
      if (!workspaceId) return current;
      return withAccessRecovery(
        current,
        async (grant) => {
          const response = await request("session/active-workspace", { current: grant, body: { workspaceId } });
          return commit(store, grant, response, workspaceId);
        },
        async (grant) => {
          const next = await refresh(store, grant);
          if (!next) throw new Error("请先登录 Comer");
          return next;
        },
      );
    });
  }

  async function restore(store: Store, current: Credential, requestSignal: AbortSignal, rejectedToken?: string) {
    const scope = sessionScope(origin, current.session.user);
    if (!scope) throw new Error("请在网页选择有效团队后重新登录");
    if (current.session.accessToken === rejectedToken) rejected = rejectedToken;
    if (usable(current, refreshWindow)) {
      if (binding === identity(current)) return current.session;
      // A new process must confirm the cached scope with IAM. An immediate
      // local handshake already performs that check before opening the worker.
      try {
        let user = current.session.user;
        if (verifyWithLocalServer) await verifyWithLocalServer(current.session, scope);
        else {
          user = await fetchIdentity(
            origin,
            current.session.accessToken,
            AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]),
          );
          if (sessionScope(origin, user) !== scope) changed();
        }
        const latest = await reload(store, current);
        requestSignal.throwIfAborted();
        binding = identity(latest);
        return { ...latest.session, user };
      } catch (error) {
        if (!(error instanceof AccessTokenRejected)) throw error;
        rejected = current.session.accessToken;
      }
    }
    const next = await rotate(store, current);
    requestSignal.throwIfAborted();
    if (next) binding = identity(next);
    return next?.session;
  }

  async function authenticate(
    openBrowser?: (url: string) => void | Promise<void>,
    rejectedToken?: string,
    cancel?: AbortSignal,
  ) {
    const requestSignal = cancel ? AbortSignal.any([signal, cancel]) : signal;
    const store = await credentialStore(origin, signal);
    const snapshot = await store.load();
    requestSignal.throwIfAborted();
    const current = snapshot && "session" in snapshot ? snapshot : undefined;
    if (!openBrowser) assertCurrent(current);
    if (current) {
      const session = await restore(store, current, requestSignal, rejectedToken);
      if (session) return session;
    }
    if (!openBrowser) throw new Error("请先运行 comer login 登录平台");
    return store.consent(requestSignal, async (waited) => {
      const latest = await store.load();
      requestSignal.throwIfAborted();
      if (latest && "session" in latest) {
        // The other client just completed the same authorization.
        if (!sessionScope(origin, latest.session.user) || !usable(latest)) changed();
        binding = identity(latest);
        return latest.session;
      }
      if (!latest && (waited || (snapshot && "pending" in snapshot))) changed();
      const pending = { origin, generation: randomUUID(), pending: true } as const;
      if (!(await store.compareAndSave(latest, pending, requestSignal))) changed();
      try {
        const grant = await browserGrant(origin, requestSignal, openBrowser);
        if ((await store.load())?.generation !== pending.generation) changed();
        const response = await request("login/native", { body: grant, requestSignal });
        const next = await commit(store, pending, response, undefined, requestSignal);
        if (!next) throw new Error("请重新登录");
        return next.session;
      } catch (error) {
        await store.compareAndSave(pending, undefined, new AbortController().signal);
        throw error;
      }
    });
  }

  async function switchWorkspace(workspaceId: string) {
    const store = await credentialStore(origin, signal);
    const current = await store.load();
    if (!current || !("session" in current) || !binding) throw new Error("请先登录 Comer");
    assertCurrent(current);
    const next = await rotate(store, current, workspaceId);
    if (!next) throw new Error("请先登录 Comer");
    return next.session;
  }

  async function logout() {
    const store = await credentialStore(origin, signal);
    const current = await store.deleteForLogout(assertCurrent);
    binding = undefined;
    rejected = undefined;
    if (!current) return;
    try {
      if (!(await request("logout", { current })).ok) throw new Error();
    } catch {
      throw new Error("已清除本机登录，但未确认平台撤销成功");
    }
  }
  return { authenticate, logout, switchWorkspace };
}
