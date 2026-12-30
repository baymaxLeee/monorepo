import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { cp, mkdtemp, rename, rm, stat, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cliDirectory } from "@repo/agent-plugins/cli";
import resources from "@repo/agent-product/resources";
import { expect, it } from "vitest";

import { localProtocol } from "../contracts/app-server.generated";
import { LocalClient } from "../src/client";
import { holdRuntimeDirectory } from "../src/runtime-home";
import { endpoint, readFrames, writeFrame } from "../src/socket";

it("assembles split UTF-8 and refuses a final command without its delimiter", () => {
  const socket = new Socket();
  const frames: unknown[] = [];
  readFrames(socket, (frame) => frames.push(frame));
  const bytes = Buffer.from('"输入"\n{"method":"list"}\n{"method":"send"}');
  socket.emit("data", bytes.subarray(0, 2));
  socket.emit("data", bytes.subarray(2));
  socket.emit("end");
  socket.destroy();
  expect(frames).toEqual(["输入", { method: "list" }]);
});

const bundle = join(import.meta.dirname, "../dist");

async function startIam() {
  const state = { rejected: false, attempts: [] as string[] };
  const iam = createServer((req, res) => {
    if (req.url !== "/api/iam-server/me") {
      res.writeHead(404).end();
      return;
    }
    state.attempts.push(req.headers.authorization ?? "");
    if (state.rejected && req.headers.authorization === "Bearer test") return void res.writeHead(401).end();
    if (req.headers.authorization === "Bearer offline") return void res.writeHead(503).end();
    if (req.headers.authorization === "Bearer delayed") return;
    res.end(
      JSON.stringify({
        id: req.headers.authorization === "Bearer other" ? "other" : "user",
        activeWorkspace: { tenantId: "tenant", workspaceId: "workspace", status: "active" },
      }),
    );
  });
  iam.listen(0, "127.0.0.1");
  await once(iam, "listening");
  const login = {
    origin: "http://127.0.0.1:" + (iam.address() as AddressInfo).port,
    accessToken: "test",
    expiresAt: "2099-01-01T00:00:00Z",
  };
  return { login, state, iam };
}

it.skipIf(process.platform !== "darwin")("cancels a pending IAM handshake without opening a partition", async () => {
  const home = await mkdtemp(join(tmpdir(), "local-abort-"));
  const target = endpoint(home);
  const { login, state, iam } = await startIam();
  const abort = new AbortController();
  const events: unknown[] = [];
  const opening = LocalClient.open(bundle, home, { ...login, accessToken: "delayed" }, (event) => events.push(event), {
    signal: abort.signal,
    expectedScope: "unused",
  });
  try {
    await expect.poll(() => state.attempts.length, { timeout: 5000 }).toBe(1);
    abort.abort();
    const settled = opening.catch((error: unknown) => error);
    await expect.poll(() => existsSync(target.path)).toBe(false);
    expect(await settled).toBe(abort.signal.reason);
    expect(existsSync(join(home, "sessions"))).toBe(false);
    expect(events).toEqual([]);
  } finally {
    iam.closeAllConnections();
    iam.close();
    await opening.catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin")(
  "retires the last listener before reporting a failed handshake or acknowledging disconnect",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "local-handshake-"));
    const target = endpoint(home);
    const { login, state, iam } = await startIam();
    const server = spawn(join(bundle, "node"), [join(bundle, "app-server.cjs"), home], { stdio: "ignore" });
    const socket = new Socket({ allowHalfOpen: true });
    let client: LocalClient | undefined;
    try {
      await expect.poll(() => existsSync(target.path), { timeout: 5000 }).toBe(true);
      socket.connect(target.path);
      await once(socket, "connect");
      const reply = Promise.withResolvers<unknown>();
      readFrames(socket, reply.resolve);
      const id = randomUUID();
      writeFrame(socket, {
        id,
        method: "initialize",
        params: { ...login, accessToken: "offline", version: localProtocol },
      });
      await expect(reply.promise).resolves.toMatchObject({ id, authFailure: "transient" });
      expect(existsSync(target.path)).toBe(false);
      client = await LocalClient.open(bundle, home, login, () => {});
      await expect(client.call("list", {})).resolves.toMatchObject({ items: [] });
      await client.close();
      expect(existsSync(target.path)).toBe(false);
      await expect(LocalClient.open(bundle, home, login, () => {}, { expectedScope: "another" })).rejects.toThrow(
        "登录身份已改变",
      );
      expect(existsSync(target.path)).toBe(false);
      expect(state.attempts).toEqual(["Bearer offline", "Bearer test", "Bearer test"]);
    } finally {
      socket.destroy();
      if (server.exitCode === null && !server.signalCode) server.kill();
      await client?.close();
      iam.close();
      iam.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "darwin")(
  "recovers a stale socket under concurrent starts and fences identity changes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "local-server-"));
    const home = join(root, "home");
    const alias = join(root, "alias");
    const target = endpoint(home);
    expect(target.control).toMatch(/^\/private\/tmp\/comer-\d+-[a-f0-9]{32}$/);
    await symlink(home, alias);
    const { login, state, iam } = await startIam();
    const server = spawn(join(bundle, "node"), [join(bundle, "app-server.cjs"), home], { stdio: "ignore" });
    const clients: LocalClient[] = [];
    const events: string[] = [];
    async function connect(directory: string) {
      const client = await LocalClient.open(bundle, directory, login, (event) => events.push(event.type));
      clients.push(client);
      return client;
    }
    try {
      await expect.poll(() => existsSync(target.path), { timeout: 5000 }).toBe(true);
      const first = await connect(home);
      await expect(first.call("list", {})).resolves.toMatchObject({ items: [] });
      const exited = once(server, "exit");
      server.kill("SIGKILL");
      await exited;
      await expect.poll(() => first.connected).toBe(false);
      await expect(first.call("list", {})).rejects.toThrow("已关闭");
      // A socket stops accepting writes before its close event is dispatched.
      await expect.poll(() => [...events]).toEqual(["runtime-error"]);
      const directory = join(home, "sessions", readdirSync(join(home, "sessions"))[0]);
      await expect
        .poll(
          () => {
            try {
              holdRuntimeDirectory(directory)();
              return true;
            } catch {
              return false;
            }
          },
          { timeout: 5000 },
        )
        .toBe(true);
      const [desktop, cli] = await Promise.all([connect(home), connect(alias)]);
      await expect(cli.authorize({ ...login, accessToken: "offline" })).rejects.toThrow();
      await expect(cli.call("list", {})).resolves.toMatchObject({ items: [] });
      state.rejected = true;
      await expect(cli.authorize(login)).rejects.toThrow("拒绝");
      await expect(cli.call("list", {})).rejects.toThrow("登录");
      await cli.authorize({ ...login, accessToken: "renewed" });
      await expect(cli.call("list", {})).resolves.toMatchObject({ items: [] });
      state.rejected = false;
      await expect(cli.authorize({ ...login, accessToken: "other" })).rejects.toThrow("不可切换身份");
      await expect(desktop.call("list", {})).resolves.toMatchObject({ items: [] });
      await expect(
        LocalClient.open(bundle, home, { ...login, expiresAt: "2000-01-01T00:00:00Z" }, () => {}),
      ).rejects.toThrow("有效工作区");
      await expect(desktop.call("list", {})).resolves.toMatchObject({ items: [] });
    } finally {
      if (server.exitCode === null && !server.signalCode) server.kill();
      await Promise.allSettled(clients.map((client) => client.close()));
      iam.close();
      iam.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(process.platform !== "darwin")(
  "rejects the incompatible feedback protocol at initialization, before IAM or worker access",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "local-protocol-"));
    const target = endpoint(home);
    const { login, state, iam } = await startIam();
    const first = await LocalClient.open(bundle, home, login, () => {});
    const socket = new Socket();
    try {
      socket.connect(target.path);
      await once(socket, "connect");
      const reply = Promise.withResolvers<unknown>();
      readFrames(socket, reply.resolve);
      const id = randomUUID();
      writeFrame(socket, { id, method: "initialize", params: { ...login, version: 3 } });
      await expect(reply.promise).resolves.toMatchObject({ id, error: expect.stringContaining("版本不兼容") });
      expect(state.attempts).toEqual(["Bearer test"]);
      await expect(first.call("list", {})).resolves.toMatchObject({ items: [] });
    } finally {
      socket.destroy();
      await first.close();
      iam.close();
      iam.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "darwin")(
  "an incomplete installation releases the lock and removes partial files before another product starts",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "local-incomplete-"));
    const home = join(root, "home");
    const target = endpoint(home);
    const { login, state, iam } = await startIam();
    let client: LocalClient | undefined;
    try {
      await symlink(join(bundle, "node"), join(root, "node"));
      await cp(join(bundle, "app-server.cjs"), join(root, "app-server.cjs"));
      await expect(LocalClient.open(root, home, login, () => {})).rejects.toThrow("未能启动");
      expect(readdirSync(target.control)).toEqual([]);
      expect(state.attempts).toEqual([]);
      client = await LocalClient.open(bundle, home, login, () => {});
      await expect(client.call("list", {})).resolves.toMatchObject({ items: [] });
    } finally {
      await client?.close();
      iam.close();
      iam.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);

it.skipIf(process.platform !== "darwin")(
  "the surviving client can open a worker after replacing the first product installation",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "local-upgrade-"));
    const home = join(root, "home");
    const installed = join(root, "first-product");
    const target = endpoint(home);
    const { login, iam } = await startIam();
    const clients: LocalClient[] = [];
    try {
      await cp(bundle, installed, { recursive: true });
      const first = await LocalClient.open(installed, home, login, () => {});
      clients.push(first);
      const node = await stat(join(installed, "node"));
      const pinned = await stat(join(target.control, "runtime", "node"));
      if (node.dev === pinned.dev) expect(pinned.ino).toBe(node.ino);
      const peer = await LocalClient.open(bundle, home, login, () => {});
      clients.push(peer);
      await first.close();
      await rename(installed, join(root, "retired"));
      await rm(join(root, "retired"), { recursive: true });
      const key = cliDirectory(resources.shared["doubaowork-i18n"].source.clis![0]!);
      expect(readdirSync(join(target.control, "runtime", "bin", key))).toEqual(["lark-cli"]);
      for (const executable of [
        "agent-browser",
        join("bin", key, "lark-cli"),
        "agent-desktop",
        "agent-desktop-macos-helper",
      ]) {
        const file = await stat(join(target.control, "runtime", executable));
        expect(file.mode & 0o100).toBe(0o100);
        expect(file.nlink).toBe(1);
      }
      const other = await LocalClient.open(bundle, home, { ...login, accessToken: "other" }, () => {});
      clients.push(other);
      for (const active of [peer, other]) await expect(active.call("list", {})).resolves.toMatchObject({ items: [] });
      await Promise.all([peer.close(), other.close()]);
      expect(readdirSync(target.control)).toEqual([]);
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      iam.close();
      iam.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

it("bounds one stalled writer and resumes ordered frames on drain", async () => {
  const { Writable } = await import("node:stream");
  const frames: string[] = [];
  const releases: Array<() => void> = [];
  const peer = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      frames.push(String(chunk));
      releases.push(done);
    },
  }) as Socket;
  peer.on("error", () => {});
  writeFrame(peer, 1);
  writeFrame(peer, 2);
  expect(peer.writableLength).toBe(2);
  releases.shift()!();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(frames).toEqual(["1\n", "2\n"]);
  for (let i = 0; i < 1024; i++) writeFrame(peer, i);
  expect(peer.destroyed).toBe(true);
});

it.skipIf(process.platform !== "darwin")(
  "cancels a paid operation with the final connection's credentials before disconnect",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "media-server-"));
    const directory = join(root, "bundle");
    const home = join(root, "home");
    const { iam, login } = await startIam();
    const requests: Array<[string, string | undefined, string]> = [];
    const original = iam.listeners("request")[0];
    iam.removeAllListeners("request");
    iam.on("request", (req, res) => {
      if (req.url === "/api/iam-server/me") return original.call(iam, req, res);
      let body = "";
      req.on("data", (data) => (body += data));
      req.on("end", () => {
        requests.push([req.url!, req.headers.authorization, body]);
        if (req.url?.endsWith("/cancel")) res.end(JSON.stringify({ status: "cancelled" }));
      });
    });
    const ownerRef = "a".repeat(64);
    const payload = {
      ownerRef,
      tool: "generate_images",
      input: { prompts: ["sunset"], resolution: "2K", aspect_ratio: "16:9", reference_paths: [] },
      references: [],
    };
    const clients: LocalClient[] = [];
    try {
      await cp(bundle, directory, { recursive: true });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        join(directory, "runtime-worker.cjs"),
        [
          'process.on("message",m=>{ if(m.type!=="call")return;',
          'process.send({type:"result",id:m.id,method:m.method,result:null});',
          'if(m.method==="open")process.send({type:"request",id:"job",method:"media",payload:' +
            JSON.stringify(payload) +
            "});",
          'if(m.method==="close")process.send({type:"request-cancel",id:"job"}); });',
        ].join("\n"),
      );
      for (const token of ["first", "last"])
        clients.push(await LocalClient.open(directory, home, { ...login, accessToken: token }, () => {}));
      await expect.poll(() => requests.length).toBe(1);
      await clients[0].close();
      expect(requests.map(([url]) => url)).toEqual(["/api/tools-server/generations"]);
      await clients[1].close();
      expect(requests.slice(1)).toEqual([
        ["/api/tools-server/generations/cancel", "Bearer last", JSON.stringify({ tool: payload.tool, ownerRef })],
      ]);
    } finally {
      await Promise.allSettled(clients.map((c) => c.close()));
      iam.closeAllConnections();
      iam.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "darwin")(
  "rejects invalid private commands inside the packaged worker before invoking session operations",
  async () => {
    const directory = realpathSync(await mkdtemp(join(tmpdir(), "worker-contract-")));
    const worker = fork(join(bundle, "runtime-worker.cjs"), [], {
      execPath: join(bundle, "node"),
      serialization: "advanced",
      stdio: "ignore",
      execArgv: [],
    });
    async function call(method: string, payload?: unknown) {
      const id = randomUUID();
      const response = once(worker, "message");
      worker.send({ type: "call", id, method, payload });
      const [message] = await response;
      expect(message).toMatchObject({ type: "result", id });
      return message;
    }
    try {
      expect(await call("open", { directory })).toHaveProperty("error");
      const settings = {
        directory,
        principalId: "user",
        controlDirectories: [directory],
        executable: join(bundle, "node"),
        supervisor: join(bundle, "supervisor"),
        fileWorker: join(bundle, "file-worker.cjs"),
      };
      expect(await call("open", settings)).toMatchObject({ method: "open", result: null });
      expect(await call("open", settings)).toHaveProperty("error");
      for (const method of ["initialize", "__proto__", "constructor", "unknown"])
        expect(await call(method)).toHaveProperty("error", "未知本地能力");
      expect(await call("remove", "not-a-uuid")).toHaveProperty("error");
      expect(await call("projects", { unexpected: true })).toHaveProperty("error");
      expect(await call("projects")).toMatchObject({ method: "projects", result: [] });
      expect(await call("close")).toMatchObject({ method: "close", result: null });
      expect(await call("open", settings)).toHaveProperty("error");
    } finally {
      worker.kill();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
