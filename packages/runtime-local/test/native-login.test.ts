import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, mkdir, writeFile, readFile, realpath, rm, stat, symlink, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { browserGrant } from "../src/browser-login";
import { nativeLogin } from "../src/native-login";
import * as home from "../src/runtime-home";

it.skipIf(process.platform !== "darwin")(
  "serializes rotating credentials, isolates origins and prevents stale renewals after logout",
  async ({ onTestFinished }) => {
    const home = await mkdtemp(join(tmpdir(), "native-auth-"));
    vi.stubEnv("COMER_HOME", home);
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(home, { recursive: true, force: true });
    });
    const origin = "https://example.test";
    const signal = new AbortController().signal;
    const dir = join(home, "auth", createHash("sha256").update(origin).digest("hex"));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "session.json");
    let cookie = "refresh_token=start";
    const user = { id: "u", activeWorkspace: { tenantId: "t", workspaceId: "w", status: "active" } };
    const session = { user, accessToken: "expired", expiresAt: "2000-01-01T00:00:00Z" };
    const seed = () =>
      writeFile(path, JSON.stringify({ origin, cookie, session, generation: randomUUID() }), { mode: 0o600 });
    await seed();
    let status = 200;
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (url.endsWith("/me")) {
        expect(headers.get("Authorization")).toBe("Bearer temporary");
        return Response.json(user);
      }
      expect(headers.get("Origin")).toBe(origin);
      expect(headers.get("Cookie")).toBe(cookie);
      if (status !== 200 || url.endsWith("/logout")) return new Response(null, { status });
      if (url.endsWith("/session/active-workspace")) {
        expect(headers.get("Authorization")).toBe("Bearer temporary");
        user.activeWorkspace.workspaceId = JSON.parse(String(init.body)).workspaceId;
      }
      cookie = "refresh_token=" + randomUUID();
      return Response.json(
        {
          user,
          accessToken: "temporary",
          expiresAt: "2099-01-01T00:00:00Z",
        },
        { headers: { "Set-Cookie": cookie + "; HttpOnly" } },
      );
    });
    vi.stubGlobal("fetch", request);
    const a = nativeLogin(origin, signal),
      b = nativeLogin(origin, signal);
    await expect(nativeLogin("https://other.test", signal).authenticate()).rejects.toThrow("登录");
    expect(request).not.toHaveBeenCalled();
    await chmod(join(home, "auth"), 0o755);
    await expect(a.authenticate()).rejects.toThrow("权限");
    expect(request).not.toHaveBeenCalled();
    await chmod(join(home, "auth"), 0o700);
    await Promise.all([a.authenticate(), b.authenticate()]);
    expect(request.mock.calls.filter(([url]) => url.endsWith("/refresh"))).toHaveLength(1);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const raw = await readFile(path, "utf8");
    expect(raw).toContain(cookie);
    expect(raw).toContain("temporary");
    const copy = join(dir, "copy");
    await rename(path, copy);
    await symlink(copy, path);
    await expect(a.authenticate()).rejects.toThrow("权限");
    await rm(path);
    await rename(copy, path);
    await chmod(path, 0o644);
    await expect(a.authenticate()).rejects.toThrow("权限");
    await chmod(path, 0o600);
    const swapped = JSON.parse(raw);
    swapped.session.user.id = "someone-else";
    await writeFile(path, JSON.stringify(swapped));
    await expect(a.authenticate()).rejects.toThrow("变更");
    await writeFile(path, raw);
    status = 503;
    await expect(a.authenticate(undefined, "temporary")).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(raw);
    status = 200;
    await b.switchWorkspace("another");
    await expect(a.authenticate()).rejects.toThrow("变更");
    await expect(a.logout()).rejects.toThrow("变更");
    expect((await b.authenticate()).user.activeWorkspace?.workspaceId).toBe("another");
    await b.logout();
    expect(request.mock.calls.at(-1)?.[0]).toBe(origin + "/api/iam-server/logout");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await seed();
    await expect(a.authenticate()).rejects.toThrow("变更");
    status = 401;
    await expect(nativeLogin(origin, signal).authenticate()).rejects.toThrow("登录");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("rejects ambiguous callbacks without consuming the state, then closes the listener on denial", async () => {
  const controller = new AbortController();
  let callback = "";
  await expect(
    browserGrant("https://example.test", controller.signal, async (link) => {
      const params = new URL(link).searchParams;
      const state = params.get("state")!;
      callback = params.get("redirect_uri")! + "?state=" + state;
      expect((await fetch(callback + "&error=access_denied&code=" + "x".repeat(43))).status).toBe(400);
      expect((await fetch(callback + "&error=access_denied&state=" + state)).status).toBe(400);
      expect((await fetch(callback + "&error=access_denied", { method: "POST" })).status).toBe(400);
      const denied = await fetch(callback + "&error=access_denied");
      expect(denied.headers.get("cache-control")).toBe("no-store");
    }),
  ).rejects.toThrow("取消");
  await expect(fetch(callback)).rejects.toThrow();
});

it("closes the callback listener when the native window cancels sign-in", async () => {
  const controller = new AbortController();
  let callback = "";
  await expect(
    browserGrant("https://example.test", controller.signal, (link) => {
      callback = new URL(link).searchParams.get("redirect_uri")!;
      controller.abort();
    }),
  ).rejects.toThrow("取消");
  await expect(fetch(callback)).rejects.toThrow();
});

it.skipIf(process.platform !== "darwin")(
  "ignores a late grant response when the desktop login was cancelled",
  async ({ onTestFinished }) => {
    const home = await mkdtemp(join(tmpdir(), "native-cancel-"));
    vi.stubEnv("COMER_HOME", home);
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(home, { recursive: true, force: true });
    });
    const controller = new AbortController();
    const origin = "https://example.test";
    const client = nativeLogin(origin, new AbortController().signal);
    const callback = fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        controller.abort();
        return Response.json(
          {
            user: { id: "u", activeWorkspace: { tenantId: "t", workspaceId: "w", status: "active" } },
            accessToken: "late",
            expiresAt: "2099-01-01T00:00:00Z",
          },
          { headers: { "Set-Cookie": "refresh_token=late; HttpOnly" } },
        );
      }),
    );
    await expect(
      client.authenticate(
        async (link) => {
          const params = new URL(link).searchParams;
          await callback(params.get("redirect_uri") + "?code=" + "a".repeat(43) + "&state=" + params.get("state"));
        },
        undefined,
        controller.signal,
      ),
    ).rejects.toThrow();
    await expect(client.authenticate()).rejects.toThrow("登录");
  },
);

const nativeTest = it.skipIf(process.platform !== "darwin");
const origin = "https://example.test";
const session = {
  user: { id: "u", activeWorkspace: { tenantId: "t", workspaceId: "w", status: "active" } },
  accessToken: "previous",
  expiresAt: "2099-01-01T00:00:00Z",
};
const loginResponse = () =>
  Response.json({ ...session, accessToken: "next" }, { headers: { "Set-Cookie": "refresh_token=next; HttpOnly" } });
async function fixture(cleanup: (fn: () => Promise<void>) => void) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "auth-")));
  vi.stubEnv("COMER_HOME", home);
  cleanup(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });
  const dir = join(home, "auth", createHash("sha256").update(origin).digest("hex"));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "session.json");
  const create = () => nativeLogin(origin, new AbortController().signal);
  const seed = (expiresAt = session.expiresAt) =>
    writeFile(
      file,
      JSON.stringify({
        origin,
        cookie: "refresh_token=previous",
        generation: randomUUID(),
        session: { ...session, expiresAt },
      }),
      { mode: 0o600 },
    );
  return { dir, file, create, seed };
}

nativeTest("browser consent holds no commit lock and a logout fences a late sign-in", async ({ onTestFinished }) => {
  const { dir, file, create } = await fixture(onTestFinished);
  const callback = fetch;
  const waiting = Promise.withResolvers<URLSearchParams>();
  const abort = new AbortController();
  vi.stubGlobal("fetch", vi.fn(loginResponse));
  const signIn = create().authenticate((link) => waiting.resolve(new URL(link).searchParams), undefined, abort.signal);
  const result = expect(signIn).rejects.toThrow();
  try {
    const params = await waiting.promise;
    home.holdRuntimeDirectory(dir)();
    await create().logout();
    await callback(params.get("redirect_uri") + "?code=" + "a".repeat(43) + "&state=" + params.get("state"));
    await result;
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    abort.abort();
    await result;
  }
});

nativeTest("logout removes unreadable credential content but refuses unsafe files", async ({ onTestFinished }) => {
  const { dir, file, create } = await fixture(onTestFinished);
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  await writeFile(file, "{broken", { mode: 0o644 });
  await chmod(file, 0o644);
  await expect(create().logout()).rejects.toThrow("权限");
  await chmod(file, 0o600);
  const other = join(dir, "copy");
  await rename(file, other);
  await symlink(other, file);
  await expect(create().logout()).rejects.toThrow("权限");
  await rm(file);
  await rename(other, file);
  await expect(create().authenticate()).rejects.toThrow("凭据");
  await create().logout();
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  expect(request).not.toHaveBeenCalled();
});

nativeTest.for([200, 401, 503])(
  "refresh %i cannot overwrite or delete a different login",
  async (status, { onTestFinished }) => {
    const { dir, file, create, seed } = await fixture(onTestFinished);
    await seed();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(session.user)),
    );
    const a = create();
    await a.authenticate();
    let replacement = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        home.holdRuntimeDirectory(dir)();
        await seed();
        replacement = await readFile(file, "utf8");
        return status === 200 ? loginResponse() : new Response(null, { status });
      }),
    );
    await expect(a.authenticate(undefined, session.accessToken)).rejects.toThrow("变更");
    expect(await readFile(file, "utf8")).toBe(replacement);
  },
);

nativeTest("a rejected workspace bearer does not invalidate the refresh grant", async ({ onTestFinished }) => {
  const { create, seed, file } = await fixture(onTestFinished);
  await seed();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(session.user)),
  );
  const client = create();
  await client.authenticate();
  const request = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/refresh")) return loginResponse();
    const token = new Headers(init.headers).get("Authorization");
    if (token === "Bearer previous") return Response.json({ title: "invalid_access_token" }, { status: 401 });
    return Response.json({ title: "not_active_member" }, { status: 403 });
  });
  vi.stubGlobal("fetch", request);
  await expect(client.switchWorkspace("other")).rejects.toThrow("无法切换");
  expect((await client.authenticate()).accessToken).toBe("next");
  expect(request.mock.calls.map(([, init]) => new Headers(init.headers).get("Cookie"))).toEqual([
    "refresh_token=previous",
    "refresh_token=previous",
    "refresh_token=next",
  ]);
  expect(JSON.parse(await readFile(file, "utf8")).session.user.activeWorkspace.workspaceId).toBe("w");
});

nativeTest("temporary renewal failures preserve only a usable, unrejected credential", async ({ onTestFinished }) => {
  const { create, seed, file } = await fixture(onTestFinished);
  await seed(new Date(Date.now() + 20000).toISOString());
  const original = await readFile(file, "utf8");
  const request = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", request);
  const a = create();
  expect((await a.authenticate()).accessToken).toBe("previous");
  expect((await a.authenticate()).accessToken).toBe("previous");
  await expect(a.authenticate(undefined, "previous")).rejects.toThrow();
  await expect(a.authenticate()).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe(original);
  await seed("2000-01-01T00:00:00Z");
  await expect(create().authenticate()).rejects.toThrow();
});

nativeTest(
  "recovers from an interrupted refresh response without losing a usable grant",
  async ({ onTestFinished }) => {
    const { create, seed, file } = await fixture(onTestFinished);
    await seed(new Date(Date.now() + 20000).toISOString());
    const original = await readFile(file, "utf8");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError("connection interrupted"));
              },
            }),
          ),
      ),
    );
    expect((await create().authenticate()).accessToken).toBe(session.accessToken);
    expect(await readFile(file, "utf8")).toBe(original);
  },
);

nativeTest("a successful rotation arriving after logout cannot restore the grant", async ({ onTestFinished }) => {
  const { create, seed, file } = await fixture(onTestFinished);
  await seed();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const request = vi.fn(async (url: string) => {
    if (url.endsWith("/logout")) return new Response(null, { status: 200 });
    started.resolve();
    return response.promise;
  });
  vi.stubGlobal("fetch", request);
  const rotating = create().authenticate(undefined, session.accessToken);
  const outcome = expect(rotating).rejects.toThrow("变更");
  await started.promise;
  try {
    await create().logout();
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    response.resolve(loginResponse());
  }
  await outcome;
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
});

nativeTest("logout releases storage before revocation and never removes a later login", async ({ onTestFinished }) => {
  const { file, dir, seed, create } = await fixture(onTestFinished);
  await seed();
  let replacement = "";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      home.holdRuntimeDirectory(dir)();
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
      await seed();
      replacement = await readFile(file, "utf8");
      return new Response(null, { status: 503 });
    }),
  );
  await expect(create().logout()).rejects.toThrow("撤销");
  expect(replacement).not.toBe("");
  expect(await readFile(file, "utf8")).toBe(replacement);
});

nativeTest("two clients share one browser consent and one native exchange", async ({ onTestFinished }) => {
  const { create, dir } = await fixture(onTestFinished);
  const callback = fetch;
  const waiting = Promise.withResolvers<URLSearchParams>();
  const exchange = vi.fn(loginResponse);
  vi.stubGlobal("fetch", exchange);
  const open = vi.fn((link: string) => waiting.resolve(new URL(link).searchParams));
  const cancel = new AbortController();
  const first = create().authenticate(open, undefined, cancel.signal);
  const params = await waiting.promise;
  const acquire = vi.spyOn(home, "holdRuntimeDirectory");
  const second = create().authenticate(open, undefined, cancel.signal);
  const result = Promise.all([first, second]);
  try {
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledWith(join(dir, "consent")));
    expect(open).toHaveBeenCalledTimes(1);
    await callback(params.get("redirect_uri") + "?code=" + "a".repeat(43) + "&state=" + params.get("state"));
    const [one, two] = await result;
    expect(two).toEqual(one);
    expect(exchange).toHaveBeenCalledTimes(1);
  } finally {
    acquire.mockRestore();
    cancel.abort();
    await result.catch(() => {});
  }
});

nativeTest(
  "a new login during the local handshake invalidates the old connection's grant",
  async ({ onTestFinished }) => {
    const { seed } = await fixture(onTestFinished);
    await seed();
    const verify = vi.fn(async () => {
      await seed();
    });
    const login = nativeLogin(origin, new AbortController().signal, verify);
    await expect(login.authenticate()).rejects.toThrow("登录身份已变更");
    expect(verify).toHaveBeenCalledOnce();
  },
);

nativeTest("a cached bearer cannot restore a revoked web login", async ({ onTestFinished }) => {
  const { create, seed, file } = await fixture(onTestFinished);
  await seed();
  const request = vi.fn(async (_url: string) => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  await expect(create().authenticate()).rejects.toThrow("comer login");
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    origin + "/api/iam-server/me",
    origin + "/api/iam-server/refresh",
  ]);
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
});
