import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";

import {
  APP_ORIGIN,
  desktopPlatform,
  registerEmbeddedPlatform,
  resolveEmbeddedRequest,
} from "../electron/embedded-platform";

const root = path.resolve("/bundle/renderer");

it("pins the installed renderer and login origin even with development flags", async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "comer-platform-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const config = path.join(directory, "platform.json");
  const args = ["--platform-url=http://localhost:3000", "--allow-http"];
  await expect(desktopPlatform(directory, false, args)).rejects.toThrow();
  for (const invalid of ["{", "{}", '{"url":"https://site.test/path"}', '{"url":"https://site.test","prompt":true}']) {
    await writeFile(config, invalid);
    await expect(desktopPlatform(directory, false, args)).rejects.toThrow();
  }
  await writeFile(config, JSON.stringify({ url: "http://vps.test:8080/" }));
  const launch = await desktopPlatform(directory, false, args);
  expect(launch.embedded).toBe(true);
  expect(launch.url.origin).toBe("http://vps.test:8080");
});

it("accepts development URLs only through the Electron development launcher", async () => {
  const args = ["--platform-url=http://vps.test:8080/"];
  await expect(desktopPlatform(root, true, args)).rejects.toThrow("HTTPS");
  const launch = await desktopPlatform(root, true, [...args, "--allow-http"]);
  expect(launch.embedded).toBe(false);
  expect(launch.url.origin).toBe("http://vps.test:8080");
  expect((await desktopPlatform(root, true, [])).url.origin).toBe("http://localhost:3000");
});

it("routes the packaged host shell and MFE resources inside the signed bundle", () => {
  expect(APP_ORIGIN).toBe("app://platform");
  expect(resolveEmbeddedRequest(root, "app://platform/")).toEqual({
    kind: "file",
    path: path.join(root, "platform/index.html"),
  });
  expect(resolveEmbeddedRequest(root, "app://platform/platform/chat/session")).toEqual({
    kind: "file",
    path: path.join(root, "platform/index.html"),
  });
  expect(resolveEmbeddedRequest(root, "app://platform/main.123.js")).toEqual({
    kind: "file",
    path: path.join(root, "platform/main.123.js"),
  });
  expect(resolveEmbeddedRequest(root, "app://platform/mfe-chat/mf-manifest.json")).toEqual({
    kind: "file",
    path: path.join(root, "mfe-chat/mf-manifest.json"),
  });
});

it("keeps API requests remote and rejects other hosts or traversal", () => {
  expect(resolveEmbeddedRequest(root, "app://platform/api/chat-server/sessions?q=1")).toEqual({
    kind: "api",
    path: "/api/chat-server/sessions?q=1",
  });
  expect(resolveEmbeddedRequest(root, "app://other/main.js")).toEqual({ kind: "reject", status: 404 });
  expect(resolveEmbeddedRequest(root, "app://platform/mfe-chat/%2e%2e/secret.js")).toEqual({
    kind: "reject",
    status: 400,
  });
});

it("proxies API streams with the VPS cookie jar and rewrites the trusted origin", async () => {
  let handler!: (request: Request & { initiatorOrigin?: string }) => Promise<Response> | Response;
  const networkFetch = vi.fn(async () => new Response("data: ok\n\n"));
  registerEmbeddedPlatform(
    { handle: (_scheme, value) => (handler = value) },
    networkFetch,
    root,
    "http://vps.test:8080",
  );
  const request = new Request("app://platform/api/chat-server/stream", {
    method: "POST",
    headers: { authorization: "Bearer token", origin: APP_ORIGIN },
    body: "{}",
  }) as Request & { initiatorOrigin?: string };
  request.initiatorOrigin = APP_ORIGIN;
  await handler(request);
  expect(networkFetch).toHaveBeenCalledWith(
    "http://vps.test:8080/api/chat-server/stream",
    expect.objectContaining({ method: "POST", credentials: "include", redirect: "manual" }),
  );
  const calls = networkFetch.mock.calls as unknown as [string | Request, RequestInit?][];
  const init = calls[0]?.[1];
  expect(new Headers(init?.headers).get("origin")).toBe("http://vps.test:8080");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
  expect(init).toMatchObject({ duplex: "half" });
});
