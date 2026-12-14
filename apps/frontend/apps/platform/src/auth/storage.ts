import type { AuthSession, AuthUser } from "@repo/api/iam";

type StoredAuthSession = AuthSession;
type StoredAuthUser = AuthUser;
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

const LEGACY_ACCESS_TOKEN_KEY = "platform.access_token";
const LEGACY_EXPIRES_AT_KEY = "platform.access_token_expires_at";
const USER_KEY = "platform.user";

export function syncSessionFromStorage(): void {
  purgeLegacyTokenKeys();
  // A cached user from another tab cannot replace the owner of an in-memory token.
  if (sessionState.accessToken) return;
  const storedUser = readStorage(USER_KEY);
  if (storedUser === sessionState.currentUserStorage) {
    return;
  }
  sessionState.currentUserStorage = storedUser;
  sessionState.currentUser = parseJSON<StoredAuthUser>(storedUser);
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

export function getCurrentUser<T extends StoredAuthUser = StoredAuthUser>(): T | null {
  return sessionState.currentUser as T | null;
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

function notifySessionChange(user: StoredAuthUser | null): void {
  try {
    globalThis.dispatchEvent(new CustomEvent(SESSION_EVENT, { detail: { user } }));
  } catch {}
}

export function onSessionChange(handler: (user: StoredAuthUser | null) => void): () => void {
  const listener = (event: Event) => {
    const user = (event as CustomEvent<{ user: StoredAuthUser | null }>).detail?.user ?? null;
    handler(user);
  };
  globalThis.addEventListener(SESSION_EVENT, listener);
  return () => globalThis.removeEventListener(SESSION_EVENT, listener);
}

export function commitSession<T extends StoredAuthSession>(session: T): T {
  sessionState.rejectedToken = undefined;
  sessionState.accessToken = session.accessToken;
  sessionState.expiresAt = session.expiresAt;
  sessionState.currentUser = session.user;
  sessionState.currentUserStorage = JSON.stringify(sessionState.currentUser);
  writeStorage(USER_KEY, sessionState.currentUserStorage);
  notifySessionChange(sessionState.currentUser);
  return session;
}

export function clearSession(): void {
  sessionState.rejectedToken = undefined;
  sessionState.accessToken = null;
  sessionState.expiresAt = null;
  sessionState.currentUser = null;
  sessionState.currentUserStorage = null;
  purgeLegacyTokenKeys();
  writeStorage(USER_KEY, null);
  notifySessionChange(null);
}

function purgeLegacyTokenKeys(): void {
  writeStorage(LEGACY_ACCESS_TOKEN_KEY, null);
  writeStorage(LEGACY_EXPIRES_AT_KEY, null);
}

function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) {
      globalThis.localStorage?.removeItem(key);
    } else {
      globalThis.localStorage?.setItem(key, value);
    }
  } catch {}
}

function parseJSON<T>(raw: string | null): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
