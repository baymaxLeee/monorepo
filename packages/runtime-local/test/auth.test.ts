import { beforeEach, expect, it, vi } from "vitest";
const { fetch } = vi.hoisted(() => ({ fetch: vi.fn() }));

import { LocalAuth } from "../src/auth";
import { platformLaunch, platformUrl } from "../src/platform-url";
const user = { id: "user", activeWorkspace: { tenantId: "tenant", workspaceId: "workspace", status: "active" } };
const expires = "2099-01-01T00:00:00Z";
const load = async () => (await fetch()).json();
beforeEach(() => {
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
});
it("refresh is single-flight and logout fences a late refresh result", async () => {
  const scopes: (string | null)[] = [];
  const auth = new LocalAuth("https://platform.test", async (scope) => {
    scopes.push(scope);
  });
  fetch.mockResolvedValueOnce(Response.json(user));
  await auth.bind("token", expires);
  let deliver!: (response: Response) => void;
  fetch.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      deliver = resolve;
    }),
  );
  const first = auth.refresh(load),
    second = auth.refresh(load);
  const outcome = Promise.allSettled([first, second]);
  await auth.clear();
  deliver(Response.json({ accessToken: "new", expiresAt: expires, user }));
  expect((await outcome).every((result) => result.status === "rejected")).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(scopes.at(-1)).toBe(null);
  await expect(auth.fetch("/api/ai-gateway-server/models/provider")).rejects.toThrow("登录");
});
it("unapproved accounts keep Web auth but receive no local scope", async () => {
  const change = vi.fn(async () => {}),
    auth = new LocalAuth("https://platform.test", change);
  fetch.mockResolvedValueOnce(
    Response.json({ accessToken: "new", expiresAt: expires, user: { id: "u", activeWorkspace: null } }),
  );
  expect((await auth.refresh(load)).accessToken).toBe("new");
  expect(change).not.toHaveBeenCalled();
  await expect(auth.fetch("/api/ai-gateway-server/models/provider")).rejects.toThrow("工作区");
});
it("cannot act as a generic authenticated proxy", async () => {
  const auth = new LocalAuth("https://platform.test", async () => {});
  await expect(auth.fetch("https://evil.test")).rejects.toThrow("未授权");
  expect(fetch).not.toHaveBeenCalled();
});
it("returns a rejected model response after refreshing an expired bearer", async () => {
  const auth = new LocalAuth("https://platform.test", async () => {});
  const rejected = Response.json({ code: "conflict", message: "request active" }, { status: 409 });
  fetch
    .mockResolvedValueOnce(Response.json(user))
    .mockResolvedValueOnce(Response.json({ accessToken: "new", expiresAt: expires, user }))
    .mockResolvedValueOnce(rejected);

  await auth.bind("expired", "2000-01-01T00:00:00Z");
  await auth.refresh(load);
  const response = await auth.fetch("/api/ai-gateway-server/models/provider/responses", { method: "POST" });

  expect(response).toBe(rejected);
  expect(response.status).toBe(409);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[2]?.[1]).toMatchObject({ headers: { Authorization: "Bearer new" } });
});
it("lets the caller own local inference stream cancellation", async () => {
  const auth = new LocalAuth("https://platform.test", async () => {});
  fetch.mockResolvedValueOnce(Response.json(user)).mockResolvedValueOnce(new Response());
  await auth.bind("token", expires);
  const abort = new AbortController();

  await auth.fetch("/api/ai-gateway-server/models/provider/responses", {
    method: "POST",
    signal: abort.signal,
  });

  expect(fetch.mock.calls[1]?.[1]?.signal).toBe(abort.signal);
});
it("lets the caller own long-running media cancellation", async () => {
  const auth = new LocalAuth("https://platform.test", async () => {});
  fetch.mockResolvedValueOnce(Response.json(user)).mockResolvedValueOnce(new Response());
  await auth.bind("token", expires);
  const abort = new AbortController();

  await auth.fetch("/api/tools-server/generations", {
    method: "POST",
    signal: abort.signal,
  });

  expect(fetch.mock.calls[1]?.[1]?.signal).toBe(abort.signal);
});
it("allows only signed Storage upload-session paths for local media bytes", async () => {
  const auth = new LocalAuth("https://platform.test", async () => {});
  fetch.mockResolvedValueOnce(Response.json(user)).mockResolvedValueOnce(new Response(null, { status: 201 }));
  await auth.bind("token", expires);
  const path =
    "/api/storage-server/upload-sessions/019b1234-1234-7123-8123-123456789abc/content?expires=1&signature=test";

  await expect(auth.fetch(path, { method: "PUT", body: "bytes" })).resolves.toMatchObject({ status: 201 });
  expect(fetch.mock.calls[1]?.[0]).toBe(`https://platform.test${path}`);
  await expect(
    auth.fetch("/api/storage-server/upload-sessions/019b1234-1234-7123-8123-123456789abc/content"),
  ).rejects.toThrow("未授权");
});
it("pins a root Platform origin and explicitly opts in to remote HTTP", () => {
  expect(platformUrl("http://localhost:3000").origin).toBe("http://localhost:3000");
  expect(platformUrl("https://platform.test").origin).toBe("https://platform.test");
  expect(() => platformUrl("http://vps.test")).toThrow();
  expect(platformUrl("http://vps.test", true).hostname).toBe("vps.test");
  for (const value of ["file:///tmp/index.html", "https://a:b@host", "https://host/path", "https://host?token=x"])
    expect(() => platformUrl(value)).toThrow();
});
it("prompts only packaged interactive launches while explicit development URLs stay non-interactive", () => {
  expect(platformLaunch(undefined, { url: "https://default.test", prompt: true }, false)).toEqual({
    url: "https://default.test",
    allowHttp: false,
    prompt: true,
    embedded: false,
  });
  expect(platformLaunch("http://127.0.0.1:3000", { url: "https://default.test", prompt: true }, false)).toEqual({
    url: "http://127.0.0.1:3000",
    allowHttp: false,
    prompt: false,
    embedded: false,
  });
  expect(platformLaunch(undefined, null, true)).toEqual({
    url: "http://localhost:3000",
    allowHttp: true,
    prompt: false,
    embedded: false,
  });
});

it("uses bundled renderer resources only for a packaged launch", () => {
  expect(platformLaunch(undefined, { url: "http://vps.test:8080", embedded: true, allowHttp: true }, false)).toEqual({
    url: "http://vps.test:8080",
    allowHttp: true,
    prompt: false,
    embedded: true,
  });
  expect(
    platformLaunch("http://localhost:3000", { url: "http://vps.test:8080", embedded: true, allowHttp: true }, false),
  ).toEqual({ url: "http://localhost:3000", allowHttp: false, prompt: false, embedded: false });
});
it("only permits platform model operations and rejects cloud session relays", async () => {
  const auth = new LocalAuth("https://platform.test", async () => {});
  fetch.mockResolvedValueOnce(Response.json(user)).mockResolvedValueOnce(new Response());
  await auth.bind("token", expires);
  await expect(auth.fetch("/api/ai-gateway-server/models/provider/responses")).rejects.toThrow("未授权");
  await expect(auth.fetch("/api/tools-server/generations", { method: "DELETE" })).rejects.toThrow("未授权");
  await expect(auth.fetch("/api/chat-server/local-inference/stream", { method: "POST" })).rejects.toThrow("未授权");
  await expect(
    auth.fetch("/api/ai-gateway-server/models/provider/responses", { method: "POST" }),
  ).resolves.toBeInstanceOf(Response);
});
