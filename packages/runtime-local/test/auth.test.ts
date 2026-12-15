import { beforeEach, expect, it, vi } from "vitest";
const { fetch } = vi.hoisted(() => ({ fetch: vi.fn() }));

import { LocalAuth } from "../src/auth";
import { platformUrl } from "../src/platform-url";
const user = { id: "user", activeWorkspace: { tenantId: "tenant", workspaceId: "workspace", status: "active" } };
const expires = "2099-01-01T00:00:00Z";
beforeEach(() => {
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
});
it("unapproved accounts receive no local scope", async () => {
  const auth = new LocalAuth("https://platform.test");
  fetch.mockResolvedValueOnce(Response.json({ id: "u", activeWorkspace: null }));
  await auth.bind("token", expires);
  expect(auth.valid()).toBe(false);
  await expect(auth.fetch("/api/ai-gateway-server/models/provider")).rejects.toThrow("工作区");
});
it("cannot act as a generic authenticated proxy", async () => {
  const auth = new LocalAuth("https://platform.test");
  await expect(auth.fetch("https://evil.test")).rejects.toThrow("未授权");
  expect(fetch).not.toHaveBeenCalled();
});
it("returns a rejected model response after refreshing an expired bearer", async () => {
  const auth = new LocalAuth("https://platform.test");
  const rejected = Response.json({ code: "conflict", message: "request active" }, { status: 409 });
  fetch
    .mockResolvedValueOnce(Response.json(user))
    .mockResolvedValueOnce(Response.json(user))
    .mockResolvedValueOnce(rejected);

  await auth.bind("expired", "2000-01-01T00:00:00Z");
  await auth.bind("new", expires);
  const response = await auth.fetch("/api/ai-gateway-server/models/provider/responses", { method: "POST" });

  expect(response).toBe(rejected);
  expect(response.status).toBe(409);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[2]?.[1]).toMatchObject({ headers: { Authorization: "Bearer new" } });
});
it("lets the caller own local inference stream cancellation", async () => {
  const auth = new LocalAuth("https://platform.test");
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
  const auth = new LocalAuth("https://platform.test");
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
  const auth = new LocalAuth("https://platform.test");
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
it("accepts HTTP only for loopback and the deployed test origin", () => {
  expect(platformUrl("http://localhost:3000").origin).toBe("http://localhost:3000");
  expect(platformUrl("https://platform.test").origin).toBe("https://platform.test");
  expect(() => platformUrl("http://vps.test")).toThrow();
  expect(platformUrl("http://124.222.245.5:8080/").origin).toBe("http://124.222.245.5:8080");
  expect(() => platformUrl("http://124.222.245.5:8081")).toThrow();
  for (const value of ["file:///tmp/index.html", "https://a:b@host", "https://host/path", "https://host?token=x"])
    expect(() => platformUrl(value)).toThrow();
});
it("only permits platform model operations and rejects cloud session relays", async () => {
  const auth = new LocalAuth("https://platform.test");
  fetch.mockResolvedValueOnce(Response.json(user)).mockResolvedValueOnce(new Response());
  await auth.bind("token", expires);
  await expect(auth.fetch("/api/ai-gateway-server/models/provider/responses")).rejects.toThrow("未授权");
  await expect(auth.fetch("/api/tools-server/generations", { method: "DELETE" })).rejects.toThrow("未授权");
  await expect(auth.fetch("/api/chat-server/local-inference/stream", { method: "POST" })).rejects.toThrow("未授权");
  await expect(
    auth.fetch("/api/ai-gateway-server/models/provider/responses", { method: "POST" }),
  ).resolves.toBeInstanceOf(Response);
});

it("sends only the local bearer to the Tools gateway and rejects service-relative paths", async () => {
  const auth = new LocalAuth("https://platform.test");
  fetch.mockResolvedValueOnce(Response.json(user)).mockResolvedValue(new Response());
  await auth.bind("user-token", expires);
  for (const route of ["/search", "/generations/references", "/generations", "/generations/cancel"]) {
    await expect(auth.fetch(route, { method: "POST" })).rejects.toThrow("未授权");
    await auth.fetch("/api/tools-server" + route, { method: "POST" });
    expect(fetch).toHaveBeenLastCalledWith(
      "https://platform.test/api/tools-server" + route,
      expect.objectContaining({ headers: { Authorization: "Bearer user-token" }, redirect: "error" }),
    );
  }
});
