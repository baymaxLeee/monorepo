import {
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
import { registerPlatformAuth } from "@repo/shared/platform";

import {
  clearSession,
  commitSession,
  getCurrentUser,
  getToken,
  isAccessTokenValid,
  onSessionChange as onTransportSessionChange,
  syncSessionFromStorage,
} from "./storage";

export type { AuthSession, AuthUser, LoginInput as AuthCredentials, Membership, RegisterInput };
export function onSessionChange(handler: (user: AuthUser | null) => void): () => void {
  return onTransportSessionChange(handler);
}

interface SessionCoordinator {
  epoch: number;
  desktopMutation: Promise<void>;
  refreshPromise: Promise<AuthSession | null> | null;
}

const SESSION_COORDINATOR = Symbol.for("@repo/platform/session-coordinator");
const sharedGlobal = globalThis as typeof globalThis & { [SESSION_COORDINATOR]?: SessionCoordinator };
const coordinator = (sharedGlobal[SESSION_COORDINATOR] ??= {
  epoch: 0,
  desktopMutation: Promise.resolve(),
  refreshPromise: null,
});

function beginSessionOperation(): number {
  coordinator.epoch += 1;
  return coordinator.epoch;
}

function staleSessionOperation(): DOMException {
  return new DOMException("Session operation was superseded", "AbortError");
}

function syncDesktopSession(epoch: number, session: AuthSession | null): Promise<void> {
  coordinator.desktopMutation = coordinator.desktopMutation.then(async () => {
    if (epoch !== coordinator.epoch) return;
    const desktop = getDesktopBridge();
    if (!desktop) return;
    try {
      if (session) {
        await desktop.bindSession(session.accessToken, session.expiresAt);
      } else {
        await desktop.clearSession();
      }
    } catch {
      // The native host retains its failed binding result and rejects local
      // operations. Web authentication remains usable for cloud conversations.
    }
  });
  return coordinator.desktopMutation;
}

async function commitCurrentSession(epoch: number, session: AuthSession): Promise<AuthSession> {
  if (epoch !== coordinator.epoch) throw staleSessionOperation();
  commitSession(session);
  await syncDesktopSession(epoch, session);
  if (epoch !== coordinator.epoch) throw staleSessionOperation();
  return session;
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
  try {
    await logoutRequest();
  } finally {
    if (epoch === coordinator.epoch) {
      clearSession();
      await syncDesktopSession(epoch, null);
    }
  }
}

export async function refreshSession(): Promise<AuthSession | null> {
  if (coordinator.refreshPromise) return coordinator.refreshPromise;
  const epoch = beginSessionOperation();
  coordinator.refreshPromise = (async () => {
    const desktop = getDesktopBridge();
    // Native refresh remains the owner when running in the desktop host.
    try {
      const session = desktop
        ? ((await desktop.refreshSession()) as AuthSession)
        : await refreshSessionRequest({ skipErrorNotify: true });
      return await commitCurrentSession(epoch, session);
    } catch {
      if (epoch === coordinator.epoch) {
        clearSession();
        await syncDesktopSession(epoch, null);
      }
      return null;
    }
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
  const session = await switchActiveWorkspaceRequest({ workspaceId });
  if (
    (expectedUserId !== undefined && session.user.id !== expectedUserId) ||
    session.user.activeWorkspace?.workspaceId !== workspaceId
  ) {
    throw new Error("工作区切换响应与当前会话不匹配");
  }
  return commitCurrentSession(epoch, session);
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
  refreshAccessToken: async () => Boolean(await refreshSession()),
  logout,
  switchWorkspace: async (workspaceId) => {
    await switchActiveWorkspace({ workspaceId });
  },
});
