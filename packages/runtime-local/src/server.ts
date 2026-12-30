import { constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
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
import { PartitionRegistry, type PartitionClient } from "./partition-registry";
import { platformUrl } from "./platform-url";
import { holdRuntimeDirectory } from "./runtime-home";
import { sessionCommand } from "./session-commands";
import { endpoint, endFrames, readFrames, writeFrame } from "./socket";
import { availableProjects, requireWorkspaceDirectory, WorkspaceGrants } from "./workspace-grants";

declare const BUNDLED_SHELL_BINS: readonly [string, string][];

const target = endpoint(process.argv[2]);
const controls = [target.directory, target.control];
const runtime = join(target.control, "runtime");

const registry = new PartitionRegistry(target.directory, runtime, controls);

class Connection implements PartitionClient {
  auth?: LocalAuth;
  readonly grants = new WorkspaceGrants();
  readonly sessions = new Set<string>();
  readonly drafts = new Set<string>();
  readonly delegated = new Set<string>();
  private expiry?: NodeJS.Timeout;
  private readonly lifetime = new AbortController();
  private closed = false;
  private initializing = false;
  constructor(readonly socket: Socket) {}

  async close() {
    this.closed = true;
    this.lifetime.abort();
    clearTimeout(this.expiry);
    this.grants.clear();
    const detached = registry.detach(this);
    this.auth = undefined;
    this.drafts.clear();
    this.sessions.clear();
    this.delegated.clear();
    await detached;
  }

  notify(event: LocalEvent) {
    writeFrame(this.socket, { event });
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
    if (this.initializing || !!registry.get(this) !== (method === "authorize")) throw new Error("无效的本地握手");
    this.initializing = true;
    try {
      const input = localInitialize.parse(params);
      const origin = platformUrl(input.origin).origin;
      const auth = new LocalAuth(origin);
      try {
        await auth.bind(input.accessToken, input.expiresAt, this.lifetime.signal);
      } catch (error) {
        if (error instanceof AccessTokenRejected) this.auth?.reject(input.accessToken);
        throw error;
      }
      const scope = auth.identity();
      if (!auth.valid() || !scope) throw new Error("请先登录并选择有效工作区");
      if (this.closed) throw new Error("本地连接已关闭");
      if (registry.get(this)) {
        if (this.auth?.identity() !== scope) throw new Error("本地连接不可切换身份");
        this.bind(auth, input.expiresAt);
        return scope;
      }
      this.bind(auth, input.expiresAt);
      await registry.attach(this, scope, this.lifetime.signal);
      return scope;
    } finally {
      this.initializing = false;
    }
  }

  async dispatch(method: Exclude<LocalMethod, "disconnect">, params: unknown): Promise<unknown> {
    if (this.closed) throw new Error("本地连接已关闭");
    if (method === "initialize" || method === "authorize") return this.authorize(method, params);
    const partition = registry.get(this);
    if (!partition || !this.auth?.valid()) throw new Error("请先登录并选择有效工作区");
    await partition.ready;
    if (this.closed || !this.auth?.valid()) throw new Error("本地连接已关闭或已过期");
    const host = partition.runtime;
    switch (method) {
      case "projects":
        return availableProjects(await host.call(sessionCommand(method, params)));
      case "grantWorkspace":
        this.grants.grant(await requireWorkspaceDirectory(z.string().min(1).parse(params)));
        return null;
      case "create": {
        const input = sessionCommand(method, params).payload;
        const canonical = await requireWorkspaceDirectory(input.workspace);
        const projects = await host.call({ method: "projects", payload: undefined });
        if (!this.grants.authorize(input.workspace, canonical, projects))
          throw new Error("项目未获得授权，请重新选择项目");
        const draft = await host.call({ method, payload: { ...input, workspace: canonical } });
        if (this.closed) await host.call({ method: "discardEmpty", payload: draft.id });
        else this.drafts.add(draft.id);
        return draft;
      }
      case "importAttachment": {
        const file = z.strictObject({ id: z.uuid(), filename: z.string(), bytes: z.base64() }).parse(params);
        return host.call({ method, payload: { ...file, bytes: Buffer.from(file.bytes, "base64") } });
      }
      case "openStream":
        this.sessions.add(z.uuid().parse(params));
        return host.call(sessionCommand(method, params));
      case "openDelegatedTaskStream": {
        const opened = await host.call(sessionCommand(method, params));
        if (this.closed) await host.call({ method: "closeDelegatedTaskStream", payload: opened.subscriptionId });
        else this.delegated.add(opened.subscriptionId);
        return opened;
      }
      case "closeDelegatedTaskStream":
        if (!this.delegated.delete(z.uuid().parse(params))) return null;
        return host.call(sessionCommand(method, params));
      case "discardEmpty": {
        const id = z.uuid().parse(params);
        if (!this.drafts.has(id)) return false;
        const discarded = await host.call({ method, payload: id });
        if (discarded) {
          this.sessions.delete(id);
          this.drafts.delete(id);
        }
        return discarded;
      }
      case "remove": {
        const sessionId = z.uuid().parse(params);
        await host.call({ method, payload: sessionId });
        this.drafts.delete(sessionId);
        partition.publish({ type: "session-removed", sessionId }, this);
        return null;
      }
      case "send":
      case "changeHistory": {
        const command = sessionCommand(method, params);
        const { id } = command.payload;
        this.sessions.add(id);
        const response = await host.call(command);
        this.drafts.delete(id);
        partition.publish({ type: "session-changed", sessionId: id }, this);
        return response;
      }
      default:
        return host.call(sessionCommand(method, params));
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
  // Pin the worker package under the same exclusive lock as the listener.
  // Listening publishes it, releasing retires it.
  function retire() {
    process.off("exit", retire);
    try {
      rmSync(runtime, { recursive: true, force: true });
    } finally {
      release();
    }
  }
  process.once("exit", retire);
  if (existsSync(target.path)) {
    if (!lstatSync(target.path).isSocket()) throw new Error("本地端点异常");
    unlinkSync(target.path);
  }
  rmSync(runtime, { recursive: true, force: true });
  mkdirSync(runtime, { mode: 0o700 });
  // Keep the running executable's inode alive across atomic upgrades and
  // uninstall. Launching a fresh copy on every cold start is costly on macOS.
  function pin(source: string, destination: string) {
    try {
      linkSync(source, destination);
    } catch (error) {
      // Read-only installations and separate volumes may not allow a hard link.
      if (
        !["EXDEV", "EPERM", "EACCES", "EROFS", "ENOTSUP", "EMLINK"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
      copyFileSync(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
  }
  const node = join(runtime, "node");
  pin(process.execPath, node);
  for (const file of [
    "supervisor",
    "agent-browser",
    "agent-desktop",
    "agent-desktop-macos-helper",
    "runtime-worker.cjs",
    "file-worker.cjs",
  ])
    copyFileSync(join(__dirname, file), join(runtime, file), constants.COPYFILE_FICLONE);
  // Pin the private distribution across upgrades. Each Bash launch selects its own directories.
  for (const [key, bin] of BUNDLED_SHELL_BINS) {
    const directory = join(runtime, "bin", key);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    pin(join(__dirname, "bin", key, bin), join(directory, bin));
  }
  let connections = 0;
  function idle() {
    if (connections) return;
    // A peer can reconnect as soon as it sees the final response.
    server.close();
    retire();
  }
  const startup = setTimeout(idle, 15_000);
  const server = createServer((socket) => {
    connections++;
    clearTimeout(startup);
    const client = new Connection(socket);
    let shutdown: Promise<void> | undefined;
    function finish() {
      return (shutdown ??= client.close().finally(() => {
        connections--;
        idle();
      }));
    }
    socket.on("error", () => socket.destroy());
    socket.once("close", () => void finish().catch(() => {}));
    const pending = new Set<string>();
    async function respond(id: string, method: LocalMethod, params: unknown) {
      let terminal = method === "disconnect";
      try {
        const result = method === "disconnect" ? await finish() : await client.dispatch(method, params);
        writeFrame(socket, { id, result: result ?? null });
      } catch (error) {
        const authFailure: LocalAuthFailure | undefined =
          error instanceof AccessTokenRejected
            ? "rejected"
            : error instanceof TransientAuthError
              ? "transient"
              : undefined;
        if (method === "initialize" || (method === "authorize" && !authFailure)) {
          terminal = true;
          await finish().catch(() => {});
        }
        writeFrame(socket, {
          id,
          authFailure,
          error:
            error instanceof z.ZodError
              ? error.issues.some((issue) => issue.path[0] === "version")
                ? "本地运行时版本不兼容，请关闭正在使用本地会话的客户端后重试"
                : "本地请求无效"
              : error instanceof Error
                ? error.message
                : "本地请求失败",
        });
      } finally {
        pending.delete(id);
        if (terminal) endFrames(socket);
      }
    }
    readFrames(socket, (value) => {
      if (shutdown) return;
      const { id, method, params } = localRequest.parse(value);
      if (pending.has(id)) throw new Error("重复的请求");
      pending.add(id);
      void respond(id, method, params);
    });
  });
  server.listen(target.path);
}
start();
