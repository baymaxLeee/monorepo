import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { LocalClient } from "../src/client";
import { holdRuntimeDirectory } from "../src/runtime-home";
import { endpoint, readFrames } from "../src/socket";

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

it.skipIf(process.platform !== "darwin")(
  "recovers a stale socket under concurrent starts and fences identity changes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "local-server-"));
    const home = join(root, "home");
    const alias = join(root, "alias");
    const target = endpoint(home);
    expect(target.control).toMatch(/^\/private\/tmp\/comer-\d+-[a-f0-9]{32}$/);
    await symlink(home, alias);
    const bundle = join(import.meta.dirname, "../dist");
    let rejected = false;
    const iam = createServer((req, res) => {
      if (req.url !== "/api/iam-server/me") {
        res.writeHead(404).end();
        return;
      }
      if (rejected && req.headers.authorization === "Bearer test") return void res.writeHead(401).end();
      if (req.headers.authorization === "Bearer offline") return void res.writeHead(503).end();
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
      const directory = join(home, "sessions", readdirSync(join(home, "sessions"))[0]!);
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
      rejected = true;
      await expect(cli.authorize(login)).rejects.toThrow("拒绝");
      await expect(cli.call("list", {})).rejects.toThrow("登录");
      await cli.authorize({ ...login, accessToken: "renewed" });
      await expect(cli.call("list", {})).resolves.toMatchObject({ items: [] });
      rejected = false;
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
