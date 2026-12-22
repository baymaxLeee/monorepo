import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { LocalEvent, LocalSessionPage, LocalSessionSnapshot, LocalStream } from "@repo/runtime-local/bridge";
import { LocalClient } from "@repo/runtime-local/client";
import { holdRuntimeDirectory } from "@repo/runtime-local/home";
import { expect, it } from "vitest";

const bundle = resolve(import.meta.dirname, "../dist");
const expiresAt = "2099-01-01T00:00:00Z";

// Exercise the packaged browser callback without starting an actual browser.
async function login(home: string, origin?: string) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(join(home, "open"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const child = spawn(join(bundle, "comer"), ["login"], {
    cwd: home,
    env: { COMER_HOME: home, COMER_PLATFORM_URL: origin, PATH: home + ":/usr/bin:/bin" },
    timeout: 10000,
  });
  const done = once(child, "close");
  let output = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  try {
    await expect
      .poll(() => output.includes("/oauth/authorize?") || child.exitCode !== null, { timeout: 9000 })
      .toBe(true);
    const url = new URL(output.trim().split("\n").at(-1)!);
    expect(url.origin).toBe(origin ?? "http://124.222.245.5:8080");
    const params = url.searchParams;
    const callback = new URL(params.get("redirect_uri")!);
    if (!origin) {
      child.kill("SIGINT");
      expect((await done)[0]).toBe(130);
      const key = createHash("sha256").update(url.origin).digest("hex");
      await expect(stat(join(home, "auth", key, "session.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fetch(callback)).rejects.toThrow();
      await expect(stat(join(home, "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    callback.searchParams.set("state", params.get("state")!);
    callback.searchParams.set("code", params.get("code_challenge")!);
    expect((await fetch(callback)).ok).toBe(true);
    expect((await done)[0], output).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

it.skipIf(process.platform !== "darwin")(
  "opens the default Web login without setup and cancels cleanly on Ctrl+C",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "comer-login-"));
    try {
      await login(home);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "darwin")(
  "standalone CLI and a second client share admission, projection, cancellation and durable history",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "local-clients-"));
    const home = join(root, "state");
    const workspace = join(root, "project");
    await mkdir(workspace);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0,
      exchanges = 0;
    const unexpected: string[] = [];
    const requests: string[] = [];
    let firstRequest = "";
    let identity: "valid" | "changed" | "revoked" = "valid";
    const server = createServer(async (req, res) => {
      requests.push(req.method + " " + req.url);
      const user = {
        id: req.headers.authorization === "Bearer other" ? "user-b" : "user-a",
        activeWorkspace: { tenantId: "test", workspaceId: "workspace", status: "active" },
      };
      const json = (value: unknown) => res.end(JSON.stringify(value));
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/iam-server/login/native") {
        let input = "";
        for await (const chunk of req) input += chunk;
        const grant = JSON.parse(input);
        expect(grant.code).toBe(createHash("sha256").update(grant.code_verifier).digest("base64url"));
        exchanges++;
        res.setHeader("Set-Cookie", "refresh_token=initial; HttpOnly");
        json({ accessToken: "cli", expiresAt, user });
        return;
      }
      if (req.headers.authorization === "Bearer rejected") {
        res.statusCode = 401;
        res.end();
        return;
      }
      if (req.url === "/api/iam-server/me") {
        if (identity === "revoked") return void res.writeHead(401).end();
        if (identity === "changed") user.activeWorkspace.workspaceId = "different";
        json(user);
        return;
      }
      if (req.url === "/api/iam-server/refresh" && identity === "revoked") return void res.writeHead(401).end();
      if (req.url === "/api/ai-gateway-server/providers") {
        json([
          {
            id: "provider",
            model: "fixture",
            context_window_k: 500,
            provider_kind: "chat",
            is_enabled: true,
            is_default: true,
          },
        ]);
        return;
      }
      if (req.url === "/api/ai-gateway-server/models/provider") {
        json({
          providerId: "provider",
          binding: "a".repeat(64),
          supportsImageInput: true,
          model: "fixture",
          contextWindow: 100000,
          maxOutputTokens: 4096,
        });
        return;
      }
      if (req.url === "/api/ai-gateway-server/models/provider/responses") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const request = JSON.parse(raw);
        firstRequest ||= raw;
        expect(request).toMatchObject({ model: "fixture", stream: true, store: false });
        expect(req.headers["if-match"]).toBe('"' + "a".repeat(64) + '"');
        ++calls;
        if (calls === 4) {
          res.statusCode = 429;
          json({ code: "USER_TOKEN_QUOTA_EXCEEDED", message: "额度不足" });
          return;
        }
        res.setHeader("content-type", "text/event-stream");
        const send = (part: unknown) => res.write("data: " + JSON.stringify(part) + "\n\n");
        const item = { id: "msg", type: "message", role: "assistant" };
        send({ type: "response.output_item.added", output_index: 0, item });
        send({ type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "开始" });
        if (calls === 1) {
          entered.resolve();
          await release.promise;
        }
        if (calls === 2) return;
        send({
          type: "response.output_text.delta",
          item_id: "msg",
          output_index: 0,
          content_index: 0,
          delta: calls === 3 ? "**完成**" : "完成",
        });
        send({ type: "response.output_item.done", output_index: 0, item });
        send({
          type: "response.completed",
          response: {
            id: "r",
            model: "fixture",
            status: "completed",
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        });
        res.end();
        return;
      }
      unexpected.push(req.url!);
      res.statusCode = 404;
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test address");
    const origin = "http://127.0.0.1:" + address.port;
    await login(home, origin);
    const clients = new Set<LocalClient>();
    const events: LocalEvent[] = [];
    const open = async (accessToken: string) => {
      const conn = await LocalClient.open(bundle, home, { origin, accessToken, expiresAt }, (e) => events.push(e));
      clients.add(conn);
      return conn;
    };
    function withInput(input: string, ...args: string[]) {
      const proc = spawn(join(bundle, "comer"), args, {
        cwd: root,
        env: { COMER_HOME: home, COMER_PLATFORM_URL: origin, PATH: "/usr/bin:/bin" },
        timeout: 12_000,
      });
      let stdout = "",
        stderr = "";
      proc.stdout.setEncoding("utf8").on("data", (s) => {
        stdout += s;
      });
      proc.stderr.setEncoding("utf8").on("data", (s) => {
        stderr += s;
      });
      const done = once(proc, "close").then(([code]) => ({ code, stdout, stderr }));
      proc.stdin.end(input);
      return { proc, done, read: () => stdout };
    }
    const cli = (...args: string[]) => withInput("", ...args);
    const execute = cli("exec", "--workspace", "project", "--provider", "provider", "hello");
    try {
      const empty = await withInput("  \n/quit\n", "chat", "--provider", "provider", "--json").done;
      expect(empty.code).toBe(0);
      expect((await cli("list", "--account", "user", "--password-stdin").done).code).toBe(1);
      expect(empty.stdout).not.toContain('"type":"session"');
      await Promise.race([
        entered.promise,
        execute.done.then((result) => {
          throw new Error(JSON.stringify(result));
        }),
      ]);
      await expect.poll(execute.read).toBe("开始");
      const [app, peer, other] = await Promise.all([open("app"), open("peer"), open("other")]);
      await expect(open("rejected")).rejects.toThrow("登录");
      expect(() => holdRuntimeDirectory(home)).toThrow("占用");
      expect((await other.call<LocalSessionPage>("list", {})).items).toHaveLength(0);
      const { items } = await app.call<LocalSessionPage>("list", {});
      expect(items).toHaveLength(1);
      expect(items[0]!.workspace).toBe(await realpath(workspace));
      const id = items[0]!.id;
      await expect(other.call("get", { id })).rejects.toThrow();
      const [first, second] = await Promise.all([
        app.call<LocalStream>("openStream", id),
        peer.call<LocalStream>("openStream", id),
      ]);
      expect(first.segment?.chunks).toContainEqual(expect.objectContaining({ type: "text-delta", delta: "开始" }));
      expect(second.segment?.id).toBe(first.segment?.id);
      expect(first.sessionSnapshot.status).toBe("running");
      expect(first.sessionSnapshot).not.toHaveProperty("pluginActivations");
      const { instructions, tools } = JSON.parse(firstRequest) as {
        instructions: string;
        tools: { name: string; description?: string }[];
      };
      const loader = tools.find((tool) => tool.name === "load_plugin");
      expect(instructions.match(/<available_plugins>/g)).toHaveLength(1);
      expect(instructions).toContain('load_plugin({"id":"browser@builtin"})');
      expect(instructions).toContain('load_plugin({"id":"desktop@builtin"})');
      expect(instructions).not.toContain("knowledge@builtin");
      expect(loader?.description).toContain("browser@builtin");
      expect(loader?.description).toContain("desktop@builtin");
      expect(instructions).toContain('load_plugin({"id":"doubaowork-i18n@builtin"})');
      expect(firstRequest).not.toContain("doubaowork-i18n@builtin:i18n-inspect");
      expect(tools.some((tool) => /^(browser|desktop|doubaowork-i18n)__/u.test(tool.name))).toBe(false);
      expect(firstRequest).not.toContain("tools.select(input:");
      expect(firstRequest).not.toContain("macOS Accessibility");
      const start = first.segment?.chunks.find((chunk) => chunk.type === "start");
      expect(start).toMatchObject({
        messageId: first.sessionSnapshot.turnId,
        messageMetadata: { startedAt: expect.any(String), status: "streaming" },
      });
      expect(second.segment?.chunks.find((chunk) => chunk.type === "start")).toEqual(start);
      await expect(
        app.call("send", { id, messageId: randomUUID(), parts: [{ type: "text", text: "race" }] }),
      ).rejects.toThrow("执行");
      await expect(peer.call("stop", { id, expectedTurnId: randomUUID() })).rejects.toThrow("轮次");
      const draft = await peer.call<LocalSessionSnapshot>("create", {
        workspace,
        providerId: "provider",
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
      });
      expect(await app.call("discardEmpty", draft.id)).toBe(false);
      expect((await app.call<LocalSessionPage>("list", {})).items.map((item) => item.id)).toEqual([id]);
      const imported = await peer.call<string>("importAttachment", {
        id: draft.id,
        filename: "draft.txt",
        bytes: Buffer.from("private"),
      });
      await peer.close();
      await expect
        .poll(async () => realpath(imported).catch((error: NodeJS.ErrnoException) => error.code))
        .toBe("ENOENT");
      await expect(app.call("get", { id: draft.id })).rejects.toThrow(
        "Runtime Session " + draft.id + " does not exist",
      );
      release.resolve();
      const result = await execute.done;
      expect(result).toMatchObject({ code: 0, stdout: "开始完成\n" });
      expect(result.stderr).toContain(id);
      expect(
        events.some(
          (e) =>
            e.type === "stream" &&
            e.segmentId === first.segment?.id &&
            e.chunk?.type === "text-delta" &&
            e.chunk.delta === "完成",
        ),
      ).toBe(true);
      expect(calls).toBe(1);
      for (const marker of [
        "You are Comer,",
        "The user's request defines",
        "Today's date is",
        "You are the primary agent",
      ]) {
        expect(firstRequest.split(marker).length - 1, marker).toBe(1);
      }
      const settled = await app.call<LocalSessionSnapshot>("get", { id });
      const metadata = settled.messages.at(-1)?.metadata;
      expect(metadata).toMatchObject({ durationMs: expect.any(Number), status: "completed" });
      expect(start?.messageMetadata).toMatchObject({
        startedAt: metadata && typeof metadata === "object" && "startedAt" in metadata && metadata.startedAt,
      });
      const next = await app.call("send", { id, messageId: randomUUID(), parts: [{ type: "text", text: "again" }] });
      expect(next).not.toBe(first.segment?.id);
      await expect.poll(() => calls).toBe(2);
      const live = await app.call<LocalSessionSnapshot>("get", { id });
      const stale = await cli("stop", id, "--turn", first.sessionSnapshot.turnId!).done;
      expect(stale.code).toBe(1);
      expect((await app.call<LocalSessionSnapshot>("get", { id })).status).toBe("running");
      expect((await cli("stop", id, "--turn", live.turnId!).done).code).toBe(0);
      expect((await app.call<LocalSessionSnapshot>("get", { id })).status).toBe("cancelled");
      await Promise.all([other.close(), app.close()]);
      const list = await cli("list").done;
      expect(list.code).toBe(0);
      expect(list.stdout).toContain(id);
      const resumed = await cli("resume", id).done;
      expect(resumed.code).toBe(0);
      expect(resumed.stderr).toContain("Workspace " + (await realpath(workspace)));
      expect((await cli("resume", id, "--workspace", ".").done).code).toBe(1);
      expect((await cli("exec", "--workspace", "", "--provider", "provider", "hello").done).code).toBe(1);
      expect(calls).toBe(2);
      requests.length = 0;
      const local = await cli("exec", "--provider", "provider", "hello").done;
      expect(local).toMatchObject({ code: 0, stdout: "开始**完成**\n" });
      expect(requests).toEqual([
        "GET /api/iam-server/me",
        "GET /api/ai-gateway-server/models/provider",
        "POST /api/ai-gateway-server/models/provider/responses",
      ]);
      const localId = local.stderr.match(/Session ([\da-f-]+)/)?.[1];
      expect(localId).toBeDefined();
      requests.length = 0;
      const replay = await cli("resume", localId!, "--json").done;
      expect(replay.code).toBe(0);
      expect(requests).toEqual(["GET /api/iam-server/me"]);
      expect(
        replay.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toContainEqual(expect.objectContaining({ type: "history", role: "assistant", text: "开始**完成**" }));
      const pipe = await withInput("/model unavailable\n", "resume", localId!, "--json").done;
      expect(pipe.stdout).toContain("Available models: provider");
      expect(pipe.stdout).not.toContain("\x1b");
      expect((await cli("list").done).stdout).toContain("\t" + (await realpath(root)) + "\n");
      expect(calls).toBe(3);
      const refused = await cli("exec", "--provider", "provider", "quota").done;
      expect(refused.code).toBe(1);
      expect(refused.stdout.trim()).toBe("");
      expect(refused.stderr.match(/Warning: 当前可用 AI token 额度不足/g)).toHaveLength(1);
      const refusedId = refused.stderr.match(/Session ([\da-f-]+)/)?.[1];
      expect(refusedId).toBeDefined();
      const restored = await cli("resume", refusedId!, "--json").done;
      expect(
        restored.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toContainEqual({
        type: "notice",
        level: "warning",
        code: "USER_TOKEN_QUOTA_EXCEEDED",
        message: "当前可用 AI token 额度不足以预留本次请求。请缩短上下文或联系管理员调整额度。",
      });
      expect(calls).toBe(4);
      identity = "changed";
      requests.length = 0;
      const changed = await cli("exec", "--session", id, "must not run").done;
      expect(changed).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("身份") });
      expect(requests).toEqual(["GET /api/iam-server/me"]);
      identity = "revoked";
      requests.length = 0;
      expect(await cli("list").done).toMatchObject({
        code: 1,
        stdout: "",
        stderr: expect.stringContaining("comer login"),
      });
      expect(requests).toEqual(["GET /api/iam-server/me", "POST /api/iam-server/refresh"]);
      expect((await cli("list").done).code).toBe(1);
      expect(requests).toHaveLength(2);
      expect(calls).toBe(4);
      expect(exchanges).toBe(1);
      expect(unexpected).toEqual([]);
    } finally {
      release.resolve();
      if (execute.proc.exitCode === null) execute.proc.kill();
      await Promise.allSettled([...clients].map((conn) => conn.close()));
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  25_000,
);

it.skipIf(process.platform !== "darwin")(
  "keeps a live CLI after a temporary renewal failure and renews before expiry",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "cli-renew-"));
    let rotations = 0;
    const server = createServer((req, res) => {
      if (req.url === "/api/iam-server/refresh" && ++rotations === 1) return void res.writeHead(503).end();
      res.setHeader("Set-Cookie", "refresh_token=rotated; HttpOnly");
      res.end(
        JSON.stringify({
          accessToken: "valid-" + rotations,
          expiresAt: rotations ? expiresAt : new Date(Date.now() + 6000).toISOString(),
          user: { id: "u", activeWorkspace: { tenantId: "t", workspaceId: "w", status: "active" } },
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test address");
    const origin = "http://127.0.0.1:" + address.port;
    await login(home, origin);
    const cli = spawn(join(bundle, "comer"), ["chat", "--provider", "provider", "--json"], {
      cwd: home,
      env: { COMER_HOME: home, COMER_PLATFORM_URL: origin, PATH: "/usr/bin:/bin" },
      timeout: 11000,
    });
    const done = once(cli, "close");
    let output = "";
    cli.stderr.on("data", (chunk) => (output += chunk));
    try {
      await expect.poll(() => rotations >= 2 || cli.exitCode !== null, { timeout: 9500 }).toBe(true);
      expect(cli.exitCode, output).toBeNull();
      cli.stdin.end("/quit\n");
      expect((await done)[0]).toBe(0);
      expect(rotations).toBe(2);
    } finally {
      if (cli.exitCode === null) cli.kill();
      server.close();
      server.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
  15000,
);
