import type { AuthSession, AuthUser } from "@repo/api/iam";

interface SessionState {
  rejectedToken?: string;
  accessToken: string | null;
  expiresAt: string | null;
  currentUserStorage: string | null;
  currentUser: AuthUser | null;
}

const SESSION_STATE = Symbol.for("@repo/platform/session-state");
const sharedGlobal = globalThis as typeof globalThis & { [SESSION_STATE]?: SessionState };
const sessionState = (sharedGlobal[SESSION_STATE] ??= {
  accessToken: null,
  expiresAt: null,
  currentUserStorage: null,
  currentUser: null,
});

const USER_KEY = "comer.user";

export function syncSessionFromStorage(): void {
  // A cached user from another tab cannot replace the owner of an in-memory token.
  if (sessionState.accessToken) return;
  const storedUser = readStoredUser();
  if (storedUser === sessionState.currentUserStorage) {
    return;
  }
  sessionState.currentUserStorage = storedUser;
  sessionState.currentUser = parseUser(storedUser);
}

export function rejectToken(token: string) {
  if (token === sessionState.accessToken) sessionState.rejectedToken = token;
}

export function getRejectedToken() {
  return sessionState.rejectedToken;
}

export function getToken(): string | null {
  return isAccessTokenValid(0) ? sessionState.accessToken : null;
}

export function getCurrentUser(): AuthUser | null {
  return sessionState.currentUser;
}

export function currentSession(): AuthSession | null {
  const accessToken = getToken();
  const { expiresAt, currentUser: user } = sessionState;
  return accessToken && expiresAt && user ? { accessToken, expiresAt, user } : null;
}

export function isAccessTokenValid(margin = 30_000): boolean {
  if (sessionState.rejectedToken || !sessionState.accessToken || !sessionState.expiresAt) {
    return false;
  }
  return Date.parse(sessionState.expiresAt) > Date.now() + margin;
}

const SESSION_EVENT = "api:session";

function notifySessionChange(user: AuthUser | null): void {
  try {
    globalThis.dispatchEvent(new CustomEvent(SESSION_EVENT, { detail: { user } }));
  } catch {}
}

export function onSessionChange(handler: (user: AuthUser | null) => void): () => void {
  const listener = (event: Event) => {
    const user = (event as CustomEvent<{ user: AuthUser | null }>).detail?.user ?? null;
    handler(user);
  };
  globalThis.addEventListener(SESSION_EVENT, listener);
  return () => globalThis.removeEventListener(SESSION_EVENT, listener);
}

export function commitSession(session: AuthSession): AuthSession {
  sessionState.rejectedToken = undefined;
  sessionState.accessToken = session.accessToken;
  sessionState.expiresAt = session.expiresAt;
  sessionState.currentUser = session.user;
  sessionState.currentUserStorage = JSON.stringify(sessionState.currentUser);
  writeStoredUser(sessionState.currentUserStorage);
  notifySessionChange(sessionState.currentUser);
  return session;
}

export function clearSession(): void {
  sessionState.rejectedToken = undefined;
  sessionState.accessToken = null;
  sessionState.expiresAt = null;
  sessionState.currentUser = null;
  sessionState.currentUserStorage = null;
  writeStoredUser(null);
  notifySessionChange(null);
}

function readStoredUser(): string | null {
  try {
    return globalThis.localStorage?.getItem(USER_KEY) ?? null;
  } catch {
    return null;
  }
}

function writeStoredUser(value: string | null): void {
  try {
    if (value === null) {
      globalThis.localStorage?.removeItem(USER_KEY);
    } else {
      globalThis.localStorage?.setItem(USER_KEY, value);
    }
  } catch {}
}

function parseUser(raw: string | null): AuthUser | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as AuthUser;
  } catch {
    return null;
  }
}
