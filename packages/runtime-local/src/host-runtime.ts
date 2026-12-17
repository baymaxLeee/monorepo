import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { LocalEvent } from "../contracts/bridge.generated";
import { PlatformBridge, type FetchApi } from "./host/platform-bridge";
import type { SessionCommand } from "./session-commands";
import type {
  CommandResults,
  HostMessage,
  OpenSettings,
  WorkerCommand,
  WorkerMessage,
  WorkerResult,
} from "./worker-protocol";

export class RuntimeHost {
  private child: ChildProcess | null = null;
  private readonly pending = new Map<string, { receive(result: WorkerResult): void; reject(error: Error): void }>();
  private readonly bridge: PlatformBridge;
  private openPayload: OpenSettings | null = null;
  private recovery: Promise<void> | null = null;
  private recoveryAttempts = 0;
  private closing = false;

  constructor(
    private readonly directory: string,
    fetchApi: FetchApi,
    private readonly emit: (event: LocalEvent) => void,
  ) {
    this.bridge = new PlatformBridge(fetchApi, emit);
    this.spawn();
  }

  private spawn() {
    const child = fork(join(this.directory, "runtime-worker.cjs"), [], {
      execPath: join(this.directory, "node"),
      serialization: "advanced",
      stdio: "ignore",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    this.child = child;
    child.on("error", () => child.kill());
    child.on("close", () => {
      if (this.child !== child) return;
      this.child = null;
      this.bridge.cancelAll();
      for (const callback of this.pending.values())
        callback.reject(new Error("本地运行时退出；重新打开会话后可恢复历史"));
      this.pending.clear();
      if (this.closing) return;
      if (this.recoveryAttempts > 0) return;
      this.emit({ type: "runtime-error", message: "本地运行时意外退出，正在恢复会话…" });
      this.recoveryAttempts++;
      const recovery = this.reopen();
      this.recovery = recovery;
      void recovery
        .then(() => {
          if (this.closing) return;
          this.recoveryAttempts = 0;
          this.emit({ type: "runtime-ready" });
        })
        .catch((error: unknown) => {
          if (this.closing) return;
          this.emit({
            type: "runtime-error",
            message: error instanceof Error ? `本地运行时恢复失败：${error.message}` : "本地运行时恢复失败，请重启应用",
          });
        })
        .finally(() => {
          if (this.recovery === recovery) this.recovery = null;
        });
    });

    const send = (message: HostMessage) => {
      if (this.child === child && child.connected !== false) child.send(message);
    };
    child.on("message", (message: WorkerMessage) => {
      if (this.child !== child) return;
      switch (message.type) {
        case "result": {
          const callback = this.pending.get(message.id);
          this.pending.delete(message.id);
          callback?.receive(message);
          return;
        }
        case "task-error": {
          const { parentSessionId, taskId, operation, reason } = message;
          console.warn("Local delegated task error", { parentSessionId, taskId, operation, reason });
          return;
        }
        case "event":
          this.emit(message.event);
          return;
        default:
          if (this.closing) {
            if (message.type === "request") send({ type: "response", id: message.id, error: "本地运行时正在关闭" });
            if (message.type === "model-start") send({ type: "model-response", id: message.id, status: 503 });
            return;
          }
          this.bridge.handle(message, send);
      }
    });
  }

  private async reopen() {
    this.spawn();
    if (this.openPayload) await this.rawCall({ method: "open", payload: this.openPayload });
  }

  async open(payload: OpenSettings) {
    await this.rawCall({ method: "open", payload });
    if (!this.closing) this.openPayload = payload;
  }

  async call<C extends SessionCommand>(command: C): Promise<CommandResults[C["method"]]> {
    await this.recovery;
    if (this.closing) throw new Error("本地运行时正在关闭");
    if (!this.child || this.recoveryAttempts > 0) throw new Error("本地运行时恢复失败，请重新连接本地服务");
    return this.rawCall(command);
  }

  private rawCall<C extends WorkerCommand>(command: C): Promise<CommandResults[C["method"]]> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("本地运行时不可用"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new Error("本地操作未确认，请重新读取会话"));
        },
        command.method === "close" ? 8_000 : 180_000,
      );
      const fail = (error: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      };
      this.pending.set(id, {
        receive: (reply) => {
          clearTimeout(timer);
          if ("error" in reply) reject(new Error(reply.error));
          else if (reply.method !== command.method) reject(new Error("本地运行时响应不匹配"));
          else resolve(reply.result as CommandResults[C["method"]]);
        },
        reject: fail,
      });
      try {
        child.send({ type: "call", id, ...command } satisfies HostMessage);
      } catch (error) {
        fail(error instanceof Error ? error : new Error("本地运行时不可用"));
      }
    });
  }

  async close() {
    this.closing = true;
    const child = this.child;
    // Leave time for the server to release the partition and acknowledge disconnect (10 s).
    const timeout = Promise.withResolvers<never>();
    const deadline = setTimeout(
      () => timeout.reject(new Error("本地运行时关闭或媒体取消未确认，请核对会话与生成状态")),
      8_000,
    );
    try {
      this.bridge.cancelAll();
      const worker = child
        ? this.rawCall({ method: "close", payload: undefined }).then(
            () => undefined,
            (error: Error) => error,
          )
        : undefined;
      const results = await Promise.race([Promise.all([worker, this.bridge.drain()]), timeout.promise]);
      const failure = results.find((result) => result instanceof Error);
      if (failure) throw failure;
    } finally {
      clearTimeout(deadline);
      this.bridge.dispose();
      this.openPayload = null;
      child?.kill();
    }
  }
}
