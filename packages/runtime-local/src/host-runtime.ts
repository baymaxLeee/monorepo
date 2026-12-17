import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import {
  remoteMediaRequestSchema,
  mediaRequestIdentitySchema,
  submitMedia,
  requestSearch,
  type ToolsTransport,
  cancelMedia,
  rejectedResponseMessage,
} from "@repo/platform-client/tools";
import { classifyModelNetworkFailure } from "@repo/runtime-core";
import { z } from "zod";

import type { LocalEvent } from "../contracts/bridge.generated";
import { modelRequestMaxBytes } from "../contracts/inference.generated";
type ActiveRequest = {
  controller: AbortController;
  read?: () => Promise<void>;
  cancel?: () => Promise<unknown>;
};

export class RuntimeHost {
  private child: ChildProcess | null = null;
  private pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  private requests = new Map<string, ActiveRequest>();
  private openPayload: unknown | null = null;
  private recovery: Promise<void> | null = null;
  private recoveryAttempts = 0;
  private closing = false;
  private readonly cleanup = new Set<Promise<Error | undefined>>();
  private readonly cleanupLifetime = new AbortController();
  constructor(
    private readonly directory: string,
    private readonly fetchApi: (path: string, init?: RequestInit) => Promise<Response>,
    private readonly emit: (event: LocalEvent) => void,
  ) {
    this.spawn();
  }
  private readonly tools: ToolsTransport = (path, init) => this.fetchApi("/api/tools-server" + path, init);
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
      for (const request of this.requests.values()) this.cancelRequest(request);
      this.requests.clear();
      for (const callback of this.pending.values())
        callback.reject(new Error("本地运行时退出；重新打开会话后可恢复历史"));
      this.pending.clear();
      if (this.closing) return;
      if (this.recoveryAttempts > 0) {
        this.emit({ type: "runtime-error", message: "本地运行时恢复失败，请重新连接本地服务" });
        return;
      }
      this.emit({ type: "runtime-error", message: "本地运行时意外退出，正在恢复会话…" });
      this.recoveryAttempts++;
      const recovery = this.reopen();
      this.recovery = recovery;
      void recovery
        .then(() => {
          this.recoveryAttempts = 0;
          this.emit({ type: "runtime-ready" });
        })
        .catch((error: unknown) => {
          this.emit({
            type: "runtime-error",
            message: error instanceof Error ? `本地运行时恢复失败：${error.message}` : "本地运行时恢复失败，请重启应用",
          });
        })
        .finally(() => {
          if (this.recovery === recovery) this.recovery = null;
        });
    });
    child.on("message", (message: Record<string, unknown>) => {
      if (this.child !== child) return;
      const id = String(message.id);
      if (this.closing && (message.type === "request" || message.type === "model-start")) {
        child.send({
          type: message.type === "request" ? "response" : "model-response",
          id,
          error: "本地运行时正在关闭",
          status: 503,
        });
        return;
      }
      if (message.type === "result") {
        const callback = this.pending.get(id);
        this.pending.delete(id);
        if (message.error) callback?.reject(new Error(String(message.error)));
        else callback?.resolve(message.result);
      } else if (message.type === "task-error") {
        const { parentSessionId, taskId, operation, reason } = message;
        console.warn("Local delegated task error", { parentSessionId, taskId, operation, reason });
      } else if (message.type === "event") this.emit(message.event as LocalEvent);
      else if (message.type === "request") {
        const abort = new AbortController();
        const method = String(message.method);
        const parsedMediaIdentity =
          method === "media" ? mediaRequestIdentitySchema.safeParse(message.payload) : undefined;
        if (parsedMediaIdentity && !parsedMediaIdentity.success) {
          child.send({ type: "response", id, error: "媒体任务标识无效" });
          return;
        }
        const mediaIdentity = parsedMediaIdentity?.data;
        this.requests.set(id, {
          controller: abort,
          ...(mediaIdentity
            ? { cancel: () => cancelMedia(this.tools, mediaIdentity, this.cleanupLifetime.signal) }
            : {}),
        });
        const request =
          method === "config"
            ? this.fetchApi(
                `/api/ai-gateway-server/models/${encodeURIComponent((message.payload as { providerId: string }).providerId)}`,
                { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) },
              )
            : method === "media"
              ? this.fetchMedia(message.payload, abort.signal)
              : method === "web-search"
                ? requestSearch(this.tools, message.payload, abort.signal)
                : method === "plugins"
                  ? this.fetchApi("/api/admin-server/agent-plugins/resolve", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(message.payload),
                      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
                    })
                  : Promise.reject(new Error("未知本地运行时请求"));
        void request
          .then(async (response) => {
            const payload = response.ok
              ? { result: await response.json() }
              : {
                  error: await rejectedResponseMessage(response),
                  ...((method === "config" || method === "plugins") && { capabilityStatus: response.status }),
                };
            if (!this.closing && this.child === child) child.send({ type: "response", id, ...payload });
          })
          .catch((error: unknown) => {
            if (!this.closing && this.child === child)
              child.send({
                type: "response",
                id,
                error: error instanceof Error ? error.message : "无法取得模型配置",
              });
          })
          .finally(() => this.requests.delete(id));
      } else if (message.type === "model-start") void this.openModel(child, id, message);
      else if (message.type === "model-read") void this.requests.get(id)?.read?.();
      else if (message.type === "request-cancel") {
        const request = this.requests.get(id);
        if (request) this.cancelRequest(request);
      }
    });
  }

  private cancelRequest(request: ActiveRequest) {
    if (request.controller.signal.aborted) return;
    const cancel = request.cancel;
    if (cancel) {
      // The waiting HTTP request can settle before the separate cancellation is acknowledged.
      const confirmation = cancel().then(
        () => undefined,
        () => {
          const message = "媒体任务取消未确认，请核对生成状态";
          console.warn(message);
          this.emit({ type: "runtime-error", message });
          return new Error(message);
        },
      );
      this.cleanup.add(confirmation);
      void confirmation.then(() => this.cleanup.delete(confirmation));
    }
    request.controller.abort();
  }

  private async fetchMedia(payload: unknown, signal: AbortSignal): Promise<Response> {
    const request = remoteMediaRequestSchema.parse(payload);
    return submitMedia(this.tools, request, signal, async (reference, _index, url, signal) => {
      const handle = await open(reference.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== reference.sizeBytes) {
          throw new Error(`本地参考媒体 ${reference.path} 在上传前发生变化`);
        }
        const stream = Readable.toWeb(handle.createReadStream({ autoClose: false })) as ReadableStream<Uint8Array>;
        const uploaded = await this.fetchApi(url, {
          method: "PUT",
          headers: { "Content-Type": reference.mediaType },
          body: stream,
          duplex: "half",
          signal,
        });
        if (!uploaded.ok) throw new Error(await rejectedResponseMessage(uploaded));
      } finally {
        await handle.close().catch(() => undefined);
      }
    });
  }
  private async reopen() {
    this.spawn();
    if (this.openPayload !== null) await this.rawCall("open", this.openPayload);
  }
  async call<T = unknown>(method: string, payload?: unknown): Promise<T> {
    await this.recovery;
    if (this.closing) throw new Error("本地运行时正在关闭");
    if (!this.child) {
      if (this.recoveryAttempts > 0) throw new Error("本地运行时恢复失败，请重新连接本地服务");
      this.spawn();
    }
    const result = await this.rawCall<T>(method, payload);
    if (method === "open") this.openPayload = payload;
    if (method === "close") this.openPayload = null;
    return result;
  }
  private rawCall<T = unknown>(method: string, payload?: unknown): Promise<T> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("本地运行时不可用"));
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new Error("本地操作未确认，请重新读取会话"));
        },
        method === "close" ? 8_000 : 180_000,
      );
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.send({ type: "call", id, method, payload });
    });
  }
  private async openModel(child: ChildProcess, id: string, message: Record<string, unknown>) {
    const controller = new AbortController();
    const active: ActiveRequest = { controller };
    this.requests.set(id, active);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const finish = () => {
      if (this.requests.get(id) === active) this.requests.delete(id);
      void reader?.cancel().catch(() => undefined);
    };
    controller.signal.addEventListener("abort", finish, { once: true });
    const send = (result: object) => {
      if (this.child === child && !controller.signal.aborted) child.send({ type: "model-response", id, ...result });
    };
    const fail = (error: unknown) => {
      send({ failure: classifyModelNetworkFailure(error) ?? "incomplete_stream" });
      finish();
    };
    try {
      const { body, providerId, binding } = z
        .object({
          body: z.string(),
          providerId: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/),
          binding: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .parse(message);
      if (Buffer.byteLength(body) > modelRequestMaxBytes) {
        send({ status: 413 });
        finish();
        return;
      }
      const response = await this.fetchApi(`/api/ai-gateway-server/models/${providerId}/responses`, {
        method: "POST",
        body,
        headers: { "Content-Type": "application/json", "If-Match": `"${binding}"` },
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        await response.body?.cancel();
        return;
      }
      if (!response.body) {
        send({ status: response.ok ? 502 : response.status });
        finish();
        return;
      }
      reader = response.body.getReader();
      const source = reader;
      let reading = false;
      active.read = async () => {
        if (reading) return;
        reading = true;
        try {
          const { done, value } = await source.read();
          send({ done, value });
          if (done) finish();
        } catch (error) {
          fail(error);
        } finally {
          reading = false;
        }
      };
      send({
        status: response.status,
        body: true,
        contentType: response.headers.get("content-type"),
        retryAfter: response.headers.get("retry-after"),
      });
    } catch (error) {
      fail(error);
    }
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
      for (const request of this.requests.values()) this.cancelRequest(request);
      const worker = child
        ? this.rawCall("close").then(
            () => undefined,
            (error: Error) => error,
          )
        : undefined;
      const results = await Promise.race([Promise.all([worker, ...this.cleanup]), timeout.promise]);
      const failure = results.find((result) => result instanceof Error);
      if (failure) throw failure;
    } finally {
      clearTimeout(deadline);
      this.cleanupLifetime.abort();
      this.openPayload = null;
      child?.kill();
    }
  }
}
