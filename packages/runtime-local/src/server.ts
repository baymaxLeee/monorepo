import { existsSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import {
  localRequest,
  localInitialize,
  type LocalAuthFailure,
  type LocalMethod,
} from "../contracts/app-server.generated";
import type { LocalEvent } from "../contracts/bridge.generated";
import { AccessTokenRejected, LocalAuth, TransientAuthError } from "./auth";
import { RuntimeHost } from "./host-runtime";
import { platformUrl } from "./platform-url";
import { holdRuntimeDirectory, scopedSessionDirectory } from "./runtime-home";
import { importLocalPlugin, listLocalPlugins } from "./runtime/local-plugins";
import { endpoint, readFrames, writeFrame } from "./socket";
import { WorkspaceGrants } from "./workspace-grants";

const target = endpoint(process.argv[2]!);
const profile = process.argv[3];
const controls = [target.directory, target.control];
// A terminal may start the service before a desktop connects.
const support = join(homedir(), "Library/Application Support");
for (const path of [profile, join(support, "desktop"), join(support, "Monorepo"), join(support, "monorepo-desktop")]) {
  if (path && existsSync(path)) controls.push(realpathSync(path));
}

class Partition {
  readonly clients = new Set<Connection>();
  readonly runtime: RuntimeHost;
  readonly ready: Promise<unknown>;
  constructor(
    readonly directory: string,
    principalId: string,
  ) {
    this.runtime = new RuntimeHost(
      __dirname,
      (path, init) => {
        const client = Array.from(this.clients).find((candidate) => candidate.auth?.valid());
        if (!client?.auth) throw new Error("请先登录并选择工作区");
        return client.auth.fetch(path, init);
      },
      (event) => this.publish(event),
    );
    this.ready = this.runtime.call("open", {
      directory,
      principalId,
      controlDirectories: [...new Set(controls)],
      supervisor: join(__dirname, "supervisor"),
      executable: process.execPath,
      fileWorker: join(__dirname, "file-worker.cjs"),
    });
  }
  publish(event: LocalEvent, except?: Connection) {
    for (const client of this.clients) {
      if (client === except || !client.auth?.valid()) continue;
      if (event.type === "stream") {
        if (!client.sessions.has(event.sessionId)) continue;
        if (event.chunk === null) client.sessions.delete(event.sessionId);
      }
      if (event.type === "delegated-task-stream") {
        if (!client.delegated.has(event.subscriptionId)) continue;
        if (!event.frame) client.delegated.delete(event.subscriptionId);
      }
      writeFrame(client.socket, { event });
    }
  }
}
const partitions = new Map<string, Partition>();
const closing = new Map<string, Promise<void>>();

class Connection {
  auth?: LocalAuth;
  partition?: Partition;
  readonly grants = new WorkspaceGrants();
  readonly sessions = new Set<string>();
  private readonly drafts = new Set<string>();
  readonly delegated = new Set<string>();
  private expiry?: NodeJS.Timeout;
  private closed = false;
  private initializing = false;
  constructor(readonly socket: Socket) {}

  async close() {
    this.closed = true;
    clearTimeout(this.expiry);
    this.grants.clear();
    const partition = this.partition;
    if (!partition) return;
    this.partition = undefined;
    partition.clients.delete(this);
    if (partition.clients.size) {
      for (const id of this.drafts) void partition.runtime.call("discardEmpty", id).catch(() => {});
      for (const id of this.delegated) void partition.runtime.call("closeDelegatedTaskStream", id).catch(() => {});
      return;
    }
    partitions.delete(partition.directory);
    const shutdown = partition.runtime.close().finally(() => closing.delete(partition.directory));
    closing.set(partition.directory, shutdown);
    await shutdown;
  }

  private bind(auth: LocalAuth, expiresAt: string) {
    clearTimeout(this.expiry);
    this.auth = auth;
    const deadline = Date.parse(expiresAt);
    const expire = () => {
      if (deadline <= Date.now()) this.socket.destroy();
      else this.expiry = setTimeout(expire, Math.min(deadline - Date.now(), 2 ** 31 - 1));
    };
    expire();
  }
  private async authorize(method: LocalMethod, params: unknown) {
    if (this.initializing || !!this.partition !== (method === "authorize")) throw new Error("无效的本地握手");
    this.initializing = true;
    try {
      const input = localInitialize.parse(params);
      const origin = platformUrl(input.origin, true).origin;
      const auth = new LocalAuth(origin, async () => {});
      try {
        await auth.bind(input.accessToken, input.expiresAt);
      } catch (error) {
        if (error instanceof AccessTokenRejected) this.auth?.reject(input.accessToken);
        throw error;
      }
      const scope = auth.identity();
      if (!auth.valid() || !scope) throw new Error("请先登录并选择有效工作区");
      if (this.closed) throw new Error("本地连接已关闭");
      if (this.partition) {
        if (this.auth?.identity() !== scope) throw new Error("本地连接不可切换身份");
        this.bind(auth, input.expiresAt);
        return scope;
      }
      const directory = scopedSessionDirectory(target.directory, scope);
      await closing.get(directory);
      if (this.closed || !auth.valid()) throw new Error("本地连接已关闭");
      this.bind(auth, input.expiresAt);
      const partition = partitions.get(directory) ?? new Partition(directory, scope);
      partitions.set(directory, partition);
      partition.clients.add(this);
      this.partition = partition;
      await partition.ready;
      return scope;
    } finally {
      this.initializing = false;
    }
  }

  async dispatch(method: LocalMethod, params: unknown): Promise<unknown> {
    if (this.closed) throw new Error("本地连接已关闭");
    if (method === "disconnect") return this.close();
    if (method === "initialize" || method === "authorize") return this.authorize(method, params);
    const partition = this.partition;
    if (!partition || !this.auth?.valid()) throw new Error("请先登录并选择有效工作区");
    await partition.ready;
    if (this.closed || !this.auth.valid()) throw new Error("本地连接已关闭或已过期");
    const host = partition.runtime;
    switch (method) {
      case "listLocalPlugins":
        return listLocalPlugins(partition.directory);
      case "importLocalPlugin":
        return importLocalPlugin(partition.directory, z.string().min(1).parse(params));
      case "grantWorkspace":
        this.grants.grant(realpathSync(z.string().min(1).parse(params)));
        return null;
      case "create": {
        const { workspace } = z.object({ workspace: z.string().min(1) }).parse(params);
        const canonical = realpathSync(workspace);
        if (!this.grants.authorize(canonical, await host.call<string[]>("projects")))
          throw new Error("项目未获得授权，请重新选择");
        const draft = await host.call<{ id: string }>(method, { ...(params as object), workspace: canonical });
        if (this.closed) await host.call("discardEmpty", draft.id);
        else this.drafts.add(draft.id);
        return draft;
      }
      case "importAttachment": {
        const file = z.strictObject({ id: z.uuid(), filename: z.string(), bytes: z.base64() }).parse(params);
        return host.call(method, { ...file, bytes: Buffer.from(file.bytes, "base64") });
      }
      case "openStream":
        this.sessions.add(z.uuid().parse(params));
        return host.call(method, params);
      case "openDelegatedTaskStream": {
        const opened = await host.call<{ subscriptionId: string }>(method, params);
        if (this.closed) await host.call("closeDelegatedTaskStream", opened.subscriptionId);
        else this.delegated.add(opened.subscriptionId);
        return opened;
      }
      case "closeDelegatedTaskStream":
        if (!this.delegated.delete(z.uuid().parse(params))) return null;
        return host.call(method, params);
      case "discardEmpty": {
        const id = z.uuid().parse(params);
        if (!this.drafts.has(id)) return false;
        const discarded = await host.call<boolean>(method, id);
        if (discarded) {
          this.sessions.delete(id);
          this.drafts.delete(id);
        }
        return discarded;
      }
      case "remove": {
        const sessionId = z.uuid().parse(params);
        await host.call(method, sessionId);
        this.drafts.delete(sessionId);
        for (const client of partition.clients) client.sessions.delete(sessionId);
        partition.publish({ type: "session-removed", sessionId }, this);
        return null;
      }
      case "send":
      case "changeHistory": {
        const { id } = z.object({ id: z.uuid() }).parse(params);
        this.sessions.add(id);
        const response = await host.call(method, params);
        this.drafts.delete(id);
        partition.publish({ type: "session-changed", sessionId: id }, this);
        return response;
      }
      default:
        return host.call(method, params);
    }
  }
}

function start() {
  let release: () => void;
  try {
    release = holdRuntimeDirectory(target.directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EAGAIN") return;
    throw error;
  }
  if (existsSync(target.path)) {
    if (!lstatSync(target.path).isSocket()) throw new Error("本地端点异常");
    unlinkSync(target.path);
  }
  let connections = 0;
  let draining = false;
  function idle() {
    if (connections || draining) return;
    draining = true;
    server.close(() => {
      release();
    });
  }
  const startup = setTimeout(idle, 15_000);
  const server = createServer((socket) => {
    connections++;
    clearTimeout(startup);
    const client = new Connection(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      void client
        .close()
        .catch(() => {})
        .finally(() => {
          connections--;
          idle();
        });
    });
    const pending = new Set<string>();
    readFrames(socket, (value) => {
      const { id, method, params } = localRequest.parse(value);
      if (pending.has(id)) throw new Error("重复的请求");
      pending.add(id);
      void client
        .dispatch(method, params)
        .then(
          (result) => writeFrame(socket, { id, result: result ?? null }),
          (error: unknown) => {
            const authFailure: LocalAuthFailure | undefined =
              error instanceof AccessTokenRejected
                ? "rejected"
                : error instanceof TransientAuthError
                  ? "transient"
                  : undefined;
            writeFrame(socket, {
              id,
              authFailure,
              error:
                error instanceof z.ZodError
                  ? "本地请求无效或版本不兼容"
                  : error instanceof Error
                    ? error.message
                    : "本地请求失败",
            });
            if (method === "initialize" || (method === "authorize" && !authFailure)) socket.end();
          },
        )
        .finally(() => pending.delete(id));
    });
  });
  server.listen(target.path);
}
start();
