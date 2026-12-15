import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  localProtocol,
  type LocalAuthFailure,
  type LocalInitialize,
  type LocalMethod,
} from "../contracts/app-server.generated";
import type { LocalEvent } from "../contracts/bridge.generated";
import { AccessTokenRejected, TransientAuthError } from "./auth";
import { endpoint, readFrames, writeFrame } from "./socket";

function dial(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("error", reject);
    socket.once("connect", () => resolve(socket));
  });
}

async function discover(directory: string, home: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const target = endpoint(home);
  let started = false;
  let failed = false;
  const deadline = AbortSignal.timeout(15_000);
  for (;;) {
    try {
      return await dial(target.path);
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      if (failed || deadline.aborted) throw new Error("本地 App Server 未能启动或已被占用");
      if (!started) {
        started = true;
        const child = spawn(join(directory, "node"), [join(directory, "app-server.cjs"), target.directory], {
          detached: true,
          stdio: "ignore",
          cwd: target.directory,
          env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        });
        child.on("error", () => {
          failed = true;
        });
        child.once("exit", (code) => {
          if (code !== 0) failed = true;
        });
        child.unref();
      }
      await delay(50, undefined, { signal });
    }
  }
}

export class LocalClient {
  private readonly pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  private closing = false;
  private constructor(
    private readonly socket: Socket,
    private readonly emit: (event: LocalEvent) => void,
  ) {
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      const error = new Error("本地 App Server 连接中断，请重新连接并核对会话状态");
      for (const call of this.pending.values()) call.reject(error);
      this.pending.clear();
      if (!this.closing) this.emit({ type: "runtime-error", message: error.message });
    });
    readFrames(socket, (value) => {
      const frame = value as {
        id?: string;
        result?: unknown;
        error?: string;
        authFailure?: LocalAuthFailure;
        event?: LocalEvent;
      };
      if (frame.event) {
        if (!this.closing) this.emit(frame.event);
      } else if (frame.id) {
        const request = this.pending.get(frame.id);
        this.pending.delete(frame.id);
        if (frame.authFailure === "rejected") request?.reject(new AccessTokenRejected());
        else if (frame.authFailure === "transient") request?.reject(new TransientAuthError());
        else if (frame.error) request?.reject(new Error(frame.error));
        else request?.resolve(frame.result);
      }
    });
  }
  get connected() {
    return this.socket.writable && !this.closing;
  }
  static async open(
    directory: string,
    home: string,
    auth: Omit<LocalInitialize, "version">,
    emit: (event: LocalEvent) => void,
    options?: { expectedScope: string; signal?: AbortSignal },
  ) {
    const signal = options?.signal;
    const socket = await discover(directory, home, signal);
    const client = new LocalClient(socket, emit);
    const cancel = () => {
      client.closing = true;
      socket.destroy();
    };
    let scope: string;
    try {
      signal?.throwIfAborted();
      signal?.addEventListener("abort", cancel, { once: true });
      scope = await client.call<string>("initialize", { ...auth, version: localProtocol });
      signal?.throwIfAborted();
    } catch (error) {
      cancel();
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    if (options && scope !== options.expectedScope) {
      await client.close().catch(() => {});
      throw new Error("登录身份已改变，请重试");
    }
    return client;
  }
  async authorize(auth: Omit<LocalInitialize, "version">) {
    await this.call("authorize", { ...auth, version: localProtocol });
  }
  async call<T = unknown>(method: LocalMethod, params?: unknown): Promise<T> {
    if (!this.socket.writable || this.closing) throw new Error("本地连接已关闭");
    const id = randomUUID();
    if (method === "importAttachment") {
      const file = params as { bytes: Uint8Array };
      if (!(file.bytes instanceof Uint8Array)) throw new Error("无效的附件");
      params = { ...file, bytes: Buffer.from(file.bytes).toString("base64") };
    }
    const result = Promise.withResolvers<unknown>();
    this.pending.set(id, result);
    const timer = setTimeout(
      () => result.reject(new Error("本地操作未确认，请重新读取会话")),
      method === "disconnect" ? 10_000 : 180_000,
    );
    try {
      writeFrame(this.socket, { id, method, params });
      return (await result.promise) as T;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }
  async close() {
    if (this.closing) return;
    const done = this.socket.writable ? this.call("disconnect") : Promise.resolve();
    this.closing = true;
    try {
      await done;
    } finally {
      this.socket.destroy();
    }
  }
}
