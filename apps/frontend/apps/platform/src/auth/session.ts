import { ApiError } from "@repo/api";
import {
  authorizeNative,
  type AuthSession,
  type AuthUser,
  login as loginRequest,
  logout as logoutRequest,
  refreshSession as refreshSessionRequest,
  register as registerRequest,
  switchActiveWorkspace as switchActiveWorkspaceRequest,
  type LoginInput,
  type Membership,
  type RegisterInput,
} from "@repo/api/iam";
import { getDesktopBridge } from "@repo/shared/desktop";
import { emit, Events, registerPlatformAuth } from "@repo/shared/platform";

import {
  clearSession,
  commitSession,
  currentSession,
  getCurrentUser,
  getRejectedToken,
  getToken,
  isAccessTokenValid,
  rejectToken,
  onSessionChange as onTransportSessionChange,
  syncSessionFromStorage,
} from "./storage";

export type { AuthSession, AuthUser, LoginInput as AuthCredentials, Membership, RegisterInput };
export function onSessionChange(handler: (user: AuthUser | null) => void): () => void {
  return onTransportSessionChange(handler);
}

interface SessionCoordinator {
  epoch: number;
  refreshPromise: Promise<AuthSession | null> | null;
}

const SESSION_COORDINATOR = Symbol.for("@repo/platform/session-coordinator");
const sharedGlobal = globalThis as typeof globalThis & { [SESSION_COORDINATOR]?: SessionCoordinator };
const coordinator = (sharedGlobal[SESSION_COORDINATOR] ??= {
  epoch: 0,
  refreshPromise: null,
});

function beginSessionOperation(): number {
  coordinator.epoch += 1;
  return coordinator.epoch;
}

function staleSessionOperation(): DOMException {
  return new DOMException("Session operation was superseded", "AbortError");
}

function commitCurrentSession(epoch: number, session: AuthSession): AuthSession {
  if (epoch !== coordinator.epoch) throw staleSessionOperation();
  return commitSession(session);
}

export async function loginNative(): Promise<AuthSession> {
  const desktop = getDesktopBridge();
  if (!desktop) throw new Error("请从桌面应用发起登录");
  const epoch = beginSessionOperation();
  return commitCurrentSession(epoch, (await desktop.login()) as AuthSession);
}

export async function register(input: RegisterInput): Promise<AuthSession> {
  const epoch = beginSessionOperation();
  return commitCurrentSession(epoch, await registerRequest(input));
}

export async function login(input: LoginInput): Promise<AuthSession> {
  const epoch = beginSessionOperation();
  return commitCurrentSession(epoch, await loginRequest(input));
}

export async function logout(): Promise<void> {
  const epoch = beginSessionOperation();
  const desktop = getDesktopBridge();
  try {
    if (desktop) await desktop.logout();
    else await logoutRequest({ skipErrorNotify: true });
  } catch {
    emit(Events.ApiError, "未能确认平台撤销成功，请检查登录状态。");
  } finally {
    if (epoch === coordinator.epoch) {
      clearSession();
    }
  }
}

export async function refreshSession(rejectedToken?: string): Promise<AuthSession | null> {
  if (rejectedToken) rejectToken(rejectedToken);
  if (coordinator.refreshPromise) return coordinator.refreshPromise;
  const epoch = beginSessionOperation();
  coordinator.refreshPromise = (async () => {
    const desktop = getDesktopBridge();
    const cached = () => (epoch === coordinator.epoch ? currentSession() : null);
    try {
      let session: AuthSession | undefined;
      if (desktop) {
        const result = await desktop.refreshSession(getRejectedToken());
        if (result.status === "transient") return cached();
        if (result.status === "ok") session = result.session as AuthSession;
      } else {
        session = await refreshSessionRequest({ skipErrorNotify: true });
      }
      if (session) {
        if (session.accessToken === getRejectedToken()) return null;
        return commitCurrentSession(epoch, session);
      }
    } catch (error) {
      if (
        error instanceof ApiError &&
        (!error.status || error.status === 408 || error.status === 429 || error.status >= 500)
      )
        return cached();
    }
    if (epoch === coordinator.epoch) clearSession();
    return null;
  })().finally(() => {
    coordinator.refreshPromise = null;
  });
  return coordinator.refreshPromise;
}

/** Bind the session to a different active workspace (must be an active membership).
 * Rotates the refresh token and returns a freshly scoped session. */
export async function switchActiveWorkspace({ workspaceId }: { workspaceId: string }): Promise<AuthSession> {
  const expectedUserId = getCurrentUser<AuthUser>()?.id;
  const epoch = beginSessionOperation();
  const desktop = getDesktopBridge();
  const session = desktop
    ? ((await desktop.switchWorkspace(workspaceId)) as AuthSession)
    : await switchActiveWorkspaceRequest({ workspaceId });
  if (
    (expectedUserId !== undefined && session.user.id !== expectedUserId) ||
    session.user.activeWorkspace?.workspaceId !== workspaceId
  ) {
    throw new Error("工作区切换响应与当前会话不匹配");
  }
  return commitCurrentSession(epoch, session);
}

export async function authorizeClient(userId: string, workspaceId: string, challenge: string, redirect: string) {
  const { code } = await authorizeNative({
    userId,
    workspaceId,
    client_id: "baymax",
    code_challenge: challenge,
    redirect_uri: redirect,
  });
  return code;
}

export async function bootstrapSession(): Promise<AuthUser | null> {
  syncSessionFromStorage();

  if (isAccessTokenValid() && getCurrentUser<AuthUser>()) {
    return getCurrentUser<AuthUser>();
  }

  const refreshed = await refreshSession();
  return refreshed?.user ?? null;
}

registerPlatformAuth({
  getAccessToken: getToken,
  isAccessTokenValid,
  refreshAccessToken: async (rejectedToken) => {
    const session = await refreshSession(rejectedToken);
    return !!session && session.accessToken !== rejectedToken;
  },
  logout,
  switchWorkspace: async (workspaceId) => {
    await switchActiveWorkspace({ workspaceId });
  },
});
