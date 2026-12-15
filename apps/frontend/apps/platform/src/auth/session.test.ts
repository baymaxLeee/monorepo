import type { AuthSession } from "@repo/api/iam";
import { desktopBridgeVersion } from "@repo/shared/desktop";
import { afterEach, expect, it, vi } from "vitest";

// Federation bundles API clients per app while sharing the runtime binding.
const runtime = await import("@repo/shared/platform");
vi.doMock("@repo/shared/platform", () => runtime);
vi.mock("@repo/observability", () => ({ attachAxios: vi.fn() }));

const session: AuthSession = {
  accessToken: "host-token",
  expiresAt: "2099-01-01T00:00:00Z",
  user: {
    id: "user",
    account: "user",
    email: "",
    displayName: "User",
    avatarUrl: "",
    locale: "zh",
    timezone: "UTC",
    theme: "system",
    marketingOptIn: false,
    emailVerified: false,
    roles: [],
    memberships: [],
    activeWorkspace: null,
  },
};

let clearHost: (() => void) | undefined;

async function host() {
  vi.resetModules();
  const auth = await import("./session");
  clearHost = (await import("./storage")).clearSession;
  const api = await import("@repo/api");
  const adapter = vi.fn(async (config) => ({ data: session, status: 200, statusText: "OK", headers: {}, config }));
  api.apiHttp.defaults.adapter = adapter;
  return { auth, api, adapter };
}

afterEach(() => {
  clearHost?.();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("commits login in Platform and authenticates separately bundled generated clients", async () => {
  const app = await host();
  await app.auth.login({ account: "user", password: "password" });
  vi.resetModules();
  const remote = await import("@repo/api");
  const client = await import("@repo/api/chat");
  let authorization: unknown;
  remote.apiHttp.defaults.adapter = async (config) => {
    authorization = config.headers.Authorization;
    return { data: [], status: 200, statusText: "OK", headers: {}, config };
  };
  await client.listConversations();
  expect(authorization).toBe("Bearer host-token");
  expect(app.adapter).toHaveBeenCalledTimes(1);
  expect({ ...localStorage }).toEqual({ "comer.user": JSON.stringify(session.user) });
  expect(sessionStorage.length).toBe(0);
  await runtime.getPlatformAuth()!.logout();
  expect(localStorage.length).toBe(0);
  expect(runtime.getPlatformAuth()!.getAccessToken()).toBeNull();
});

it("serializes cookie mutations across tabs without blocking preflight refresh", async () => {
  const app = await host();
  let released: Promise<unknown> = Promise.resolve();
  const acquire = vi.fn((_key: string, run: () => Promise<unknown>) => {
    const operation = released.then(run);
    released = operation.catch(() => undefined);
    return operation;
  });
  vi.stubGlobal("navigator", { locks: { request: acquire } });
  const rotated = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const requests: string[] = [];
  app.api.apiHttp.defaults.adapter = async (config) => {
    requests.push(config.url!);
    if (config.url?.endsWith("/refresh")) {
      entered.resolve();
      await rotated.promise;
    }
    return { data: session, status: 200, statusText: "OK", headers: {}, config };
  };
  const refreshing = app.auth.refreshSession();
  await entered.promise;
  const logout = app.auth.logout();
  try {
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
    expect(acquire.mock.calls[0]?.[0]).toBe(acquire.mock.calls[1]?.[0]);
    expect(requests).toEqual(["/api/iam-server/refresh"]);
  } finally {
    rotated.resolve();
    await Promise.all([refreshing, logout]);
  }
  expect(requests).toEqual(["/api/iam-server/refresh", "/api/iam-server/logout"]);
  await expect(app.auth.switchActiveWorkspace({ workspaceId: "missing" })).rejects.toThrow("工作区");
  expect(requests.slice(-2)).toEqual(["/api/iam-server/refresh", "/api/iam-server/session/active-workspace"]);
  expect(acquire).toHaveBeenCalledTimes(4);
});

it("coalesces host and remote refresh and clears credentials on refresh rejection", async () => {
  const app = await host();
  const result = await Promise.all([app.auth.refreshSession(), runtime.getPlatformAuth()!.refreshAccessToken()]);
  expect(result).toEqual([session, true]);
  expect(app.adapter).toHaveBeenCalledTimes(1);
  app.api.apiHttp.defaults.adapter = async () => {
    throw Object.assign(new Error("rejected"), {
      isAxiosError: true,
      response: { status: 401 },
      config: { url: "/api/iam-server/refresh" },
    });
  };
  expect(await app.auth.refreshSession()).toBeNull();
  expect(runtime.getPlatformAuth()!.getAccessToken()).toBeNull();
});

it.each([undefined, 503])("only reuses an unexpired Web grant on a transient %s failure", async (status) => {
  const app = await host();
  await app.auth.login({ account: "user", password: "password" });
  app.api.apiHttp.defaults.adapter = async (config) => {
    throw Object.assign(new Error("offline"), { isAxiosError: true, config, response: status && { status } });
  };
  const auth = runtime.getPlatformAuth()!;
  expect(await auth.refreshAccessToken()).toBe(true);
  expect(auth.getAccessToken()).toBe(session.accessToken);
  expect(await auth.refreshAccessToken(session.accessToken)).toBe(false);
  expect(auth.getAccessToken()).toBeNull();
  expect(await auth.refreshAccessToken()).toBe(false);
  expect(auth.getAccessToken()).toBeNull();
});

it("does not combine a cached access token with another tab's user", async () => {
  const app = await host();
  await app.auth.login({ account: "user", password: "password" });
  localStorage.setItem("comer.user", JSON.stringify({ ...session.user, id: "other" }));
  expect((await app.auth.bootstrapSession())?.id).toBe(session.user.id);
});

it("retains usable credentials on temporary outages, never replays a rejected token and reports failed revocation", async () => {
  const app = await host();
  const desktop = {
    version: desktopBridgeVersion,
    login: vi.fn().mockResolvedValue(session),
    refreshSession: vi.fn().mockResolvedValue({ status: "transient" }),
    logout: vi.fn().mockRejectedValue(new Error("revocation failed")),
  };
  vi.stubGlobal("desktop", desktop);
  await app.auth.loginNative();
  const auth = runtime.getPlatformAuth()!;
  expect(await auth.refreshAccessToken()).toBe(true);
  expect(auth.getAccessToken()).toBe(session.accessToken);
  expect(await auth.refreshAccessToken(session.accessToken)).toBe(false);
  expect(auth.getAccessToken()).toBeNull();
  expect(await auth.refreshAccessToken()).toBe(false);
  expect(desktop.refreshSession).toHaveBeenLastCalledWith(session.accessToken);
  const notice = vi.fn();
  const off = runtime.on(runtime.Events.ApiError, notice);
  try {
    await auth.logout();
    expect(notice).toHaveBeenCalledOnce();
    expect(notice.mock.calls[0]?.[0]).toContain("撤销");
    expect(auth.getAccessToken()).toBeNull();
  } finally {
    off();
  }
});

it("commits registration and workspace rotation through Platform actions", async () => {
  const app = await host();
  await app.auth.register({ account: "user", password: "password", displayName: "User", email: "user@example.test" });
  app.api.apiHttp.defaults.adapter = async (config) => ({
    data: {
      ...session,
      accessToken: "workspace-token",
      user: {
        ...session.user,
        activeWorkspace: {
          role: "member",
          status: "active",
          tenantId: "tenant",
          workspaceId: "workspace",
          workspaceName: "Workspace",
        },
      },
    },
    status: 200,
    statusText: "OK",
    headers: {},
    config,
  });
  await runtime.getPlatformAuth()!.switchWorkspace("workspace");
  expect(runtime.getPlatformAuth()!.getAccessToken()).toBe("workspace-token");
});

it("clears host credentials even when the logout request fails", async () => {
  const app = await host();
  await app.auth.login({ account: "user", password: "password" });
  app.api.apiHttp.defaults.adapter = async (config) => {
    throw Object.assign(new Error("offline"), { isAxiosError: true, config });
  };
  const notice = vi.fn();
  const off = runtime.on(runtime.Events.ApiError, notice);
  try {
    await runtime.getPlatformAuth()!.logout();
    expect(notice).toHaveBeenCalledOnce();
    expect(runtime.getPlatformAuth()!.getAccessToken()).toBeNull();
  } finally {
    off();
  }
});

it("does not let an in-flight refresh restore a logged-out session", async () => {
  const app = await host();
  let resolveRefresh!: (value: AuthSession) => void;
  app.api.apiHttp.defaults.adapter = vi.fn(
    (config) =>
      new Promise((resolve) => {
        if (config.url?.endsWith("/refresh")) {
          resolveRefresh = (value) => resolve({ data: value, status: 200, statusText: "OK", headers: {}, config });
          return;
        }
        resolve({ data: {}, status: 200, statusText: "OK", headers: {}, config });
      }),
  ) as NonNullable<typeof app.api.apiHttp.defaults.adapter>;

  const refresh = app.auth.refreshSession();
  await vi.waitFor(() => expect(resolveRefresh).toBeTypeOf("function"));
  await app.auth.logout();
  resolveRefresh(session);

  expect(await refresh).toBeNull();
  expect(runtime.getPlatformAuth()!.getAccessToken()).toBeNull();
});

it("keeps the newest workspace switch when responses arrive out of order", async () => {
  const app = await host();
  await app.auth.login({ account: "user", password: "password" });
  const pending = new Map<string, (value: AuthSession) => void>();
  app.api.apiHttp.defaults.adapter = vi.fn(
    (config) =>
      new Promise((resolve) => {
        const data = typeof config.data === "string" ? JSON.parse(config.data) : config.data;
        const workspaceId = data.workspaceId as string;
        pending.set(workspaceId, (value) =>
          resolve({ data: value, status: 200, statusText: "OK", headers: {}, config }),
        );
      }),
  ) as NonNullable<typeof app.api.apiHttp.defaults.adapter>;
  const switched = (workspaceId: string, accessToken: string): AuthSession => ({
    ...session,
    accessToken,
    user: {
      ...session.user,
      activeWorkspace: {
        role: "member",
        status: "active",
        tenantId: "tenant",
        workspaceId,
        workspaceName: workspaceId,
      },
    },
  });

  const first = app.auth.switchActiveWorkspace({ workspaceId: "first" });
  const second = app.auth.switchActiveWorkspace({ workspaceId: "second" });
  await vi.waitFor(() => expect(pending.size).toBe(2));
  pending.get("second")!(switched("second", "second-token"));
  await second;
  pending.get("first")!(switched("first", "first-token"));

  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(runtime.getPlatformAuth()!.getAccessToken()).toBe("second-token");
});

it("refreshes generated-only clients and streaming requests through Platform", async () => {
  const app = await host();
  clearHost?.();
  vi.resetModules();
  const remote = await import("@repo/api");
  let authorization: unknown;
  remote.apiHttp.defaults.adapter = async (config) => {
    authorization = config.headers.Authorization;
    return { data: [], status: 200, statusText: "OK", headers: {}, config };
  };
  await remote.request({ url: "/api/chat-server/conversations" });
  expect(authorization).toBe("Bearer host-token");
  expect(app.adapter).toHaveBeenCalledTimes(1);

  app.api.apiHttp.defaults.adapter = async (config) => ({
    data: { ...session, accessToken: "refreshed-token" },
    status: 200,
    statusText: "OK",
    headers: {},
    config,
  });
  const tokens: (string | null)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      tokens.push(new Headers(init.headers).get("Authorization"));
      return new Response(null, { status: tokens.length === 1 ? 401 : 200 });
    }),
  );
  expect((await remote.authFetch("/api/chat-server/stream")).status).toBe(200);
  expect(tokens).toEqual(["Bearer host-token", "Bearer refreshed-token"]);
});

it("uses the native host for restoration, sign-in, rejected tokens, workspace rotation and sign-out", async () => {
  const app = await host();
  const desktop = {
    version: desktopBridgeVersion,
    login: vi.fn().mockResolvedValue(session),
    refreshSession: vi
      .fn()
      .mockResolvedValueOnce({ status: "signed-out" })
      .mockResolvedValue({ status: "ok", session }),
    switchWorkspace: vi
      .fn()
      .mockResolvedValue({ ...session, user: { ...session.user, activeWorkspace: { workspaceId: "team" } } }),
    logout: vi.fn(),
  };
  vi.stubGlobal("desktop", desktop);
  await expect(app.auth.bootstrapSession()).resolves.toBeNull();
  await app.auth.loginNative();
  expect(runtime.getPlatformAuth()!.getAccessToken()).toBe("host-token");
  await runtime.getPlatformAuth()!.refreshAccessToken("host-token");
  expect(desktop.refreshSession).toHaveBeenLastCalledWith("host-token");
  clearHost?.();
  await expect(app.auth.bootstrapSession()).resolves.toEqual(session.user);
  expect(desktop.refreshSession).toHaveBeenLastCalledWith(undefined);
  await runtime.getPlatformAuth()!.switchWorkspace("team");
  expect(desktop.switchWorkspace).toHaveBeenCalledWith("team");
  await app.auth.logout();
  expect(desktop.logout).toHaveBeenCalledOnce();
  expect(app.adapter).not.toHaveBeenCalled();
  expect(runtime.getPlatformAuth()!.getAccessToken()).toBeNull();
});
