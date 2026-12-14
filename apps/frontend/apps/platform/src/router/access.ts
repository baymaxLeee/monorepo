import { type AuthUser } from "@repo/api/iam";
import { getDesktopBridge } from "@repo/shared/desktop";
import { usePlatformStore } from "@repo/shared/platform";
import { createContext, type MiddlewareFunction, redirect } from "react-router-dom";

import { bootstrapSession } from "../auth/session";
import { activeMemberships, canEnterPlatform, isSuperAdmin, landingPath } from "../onboarding";
import type { App } from "./app-registry";

export const platformUserContext = createContext<AuthUser | null>(null);

const sessionChecks = new WeakMap<AbortSignal, Promise<AuthUser | null>>();

async function resolveSession(signal: AbortSignal): Promise<AuthUser | null> {
  const pending = sessionChecks.get(signal);
  if (pending) {
    return pending;
  }

  const request = bootstrapSession().then((user) => {
    const store = usePlatformStore.getState();
    if (user) {
      if (store.user !== user) {
        store.setUser(user);
      }
    } else if (store.user) {
      store.resetPlatformState();
    }
    return user;
  });
  sessionChecks.set(signal, request);
  return request;
}

function authenticated(redirectTo: (user: AuthUser) => string | null): MiddlewareFunction {
  return async ({ request, context }) => {
    const user = await resolveSession(request.signal);
    if (!user) {
      throw redirect("/login");
    }

    const target = redirectTo(user);
    if (target) {
      throw redirect(target);
    }
    context.set(platformUserContext, user);
  };
}

export const nativeLoginMiddleware: MiddlewareFunction = async ({ request }) => {
  await resolveSession(request.signal);
};

export const guestOnlyMiddleware: MiddlewareFunction = async ({ request, context }) => {
  if (getDesktopBridge() && new URL(request.url).pathname === "/register") throw redirect("/login");
  const user = await resolveSession(request.signal);
  context.set(platformUserContext, user);
  if (user) {
    throw redirect(landingPath(user));
  }
};

export const platformAccessMiddleware = authenticated((user) => (canEnterPlatform(user) ? null : landingPath(user)));

export const pendingAccessMiddleware = authenticated((user) => {
  if (canEnterPlatform(user)) {
    return "/platform/chat";
  }
  return activeMemberships(user).length > 0 ? "/select-workspace" : null;
});

export const selectWorkspaceAccessMiddleware = authenticated((user) => {
  if (canEnterPlatform(user)) {
    return "/platform/chat";
  }
  return activeMemberships(user).length === 0 ? "/pending" : null;
});

export async function canDiscoverPlatformRoutes(signal: AbortSignal): Promise<boolean> {
  const user = await resolveSession(signal);
  return !!user && canEnterPlatform(user);
}

export function canAccessApp(user: AuthUser, app: App): boolean {
  return (
    app.is_enabled && (!app.requires_admin || isSuperAdmin(user) || user.activeWorkspace?.role === "workspace_admin")
  );
}

export function createAppAccessMiddleware(app: App): MiddlewareFunction {
  return async ({ context }) => {
    const user = context.get(platformUserContext);
    if (!user) {
      throw redirect("/login");
    }

    if (!canAccessApp(user, app)) {
      throw new Response("Not Found", { status: 404 });
    }
  };
}
