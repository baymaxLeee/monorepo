import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { classifyModelNetworkFailure, type ModelNetworkFailureReason } from "@repo/agent-runtime";
import { utilityProcess, type UtilityProcess } from "electron";
import { z } from "zod";

import type { DesktopEvent } from "../contracts/bridge.generated";
import { inferenceRecordMaxBytes, type InferenceRelayError } from "../contracts/inference.generated";
import { remoteMediaRequestSchema } from "./runtime/media-tools";

class IncompleteRelayStreamError extends Error {}

const mediaRequestIdentitySchema = z.object({
  tool: z.enum(["generate_images", "generate_video"]),
  ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
});

type ActiveRequest = {
  controller: AbortController;
  cancel?: () => Promise<void>;
};

const NETWORK_FAILURE_MESSAGES: Record<ModelNetworkFailureReason, string> = {
  dns: "模型服务域名解析失败",
  timeout: "模型连接超时",
  connection_reset: "模型连接被重置",
  incomplete_stream: "模型响应流提前中断",
  provider_unavailable: "模型服务暂时不可用",
};

function safeInferenceError(reason: ModelNetworkFailureReason | null): InferenceRelayError {
  return reason
    ? { code: "model_connection_failed", message: NETWORK_FAILURE_MESSAGES[reason], retryable: true, reason }
    : {
        code: "model_stream_interrupted",
        message: "模型响应协议错误，请重新发送消息",
        retryable: false,
        reason: "protocol",
      };
}

async function rejectedResponseMessage(response: Response) {
  let message = `模型请求失败（HTTP ${response.status}）`;
  try {
    const body: unknown = await response.json();
    if (
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { message?: unknown }).message === "string"
    ) {
      const candidate = (body as { message: string }).message.trim();
      if (candidate && candidate.length <= 200) message = candidate;
    }
  } catch {
    // The status remains authoritative when a proxy returns a non-JSON error body.
  }
  return message;
}

async function rejectedInferenceError(response: Response): Promise<InferenceRelayError> {
  // HTTP errors from the relay precede model output. The Session owns retries.
  if ([502, 503, 504].includes(response.status)) return safeInferenceError(classifyModelNetworkFailure(response));
  return {
    code: "model_request_rejected",
    message: await rejectedResponseMessage(response),
    retryable: false,
    reason: "request",
  };
}

function waitForMediaReconnect(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function isRetryableMediaResponse(response: Response): Promise<boolean> {
  if (![502, 503, 504].includes(response.status)) return false;
  try {
    const body: unknown = await response.clone().json();
    return !(
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (body as { code?: unknown }).code === "media_generation_failed"
    );
  } catch {
    return true;
  }
}

export class RuntimeHost {
  private child: UtilityProcess | null = null;
  private pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  private requests = new Map<string, ActiveRequest>();
  private openPayload: unknown | null = null;
  private recovery: Promise<void> | null = null;
  private recoveryAttempts = 0;
  private closing = false;
  constructor(
    private readonly directory: string,
    private readonly fetchApi: (path: string, init?: RequestInit) => Promise<Response>,
    private readonly emit: (event: DesktopEvent) => void,
  ) {
    this.spawn();
  }
  private spawn() {
    const child = utilityProcess.fork(join(this.directory, "runtime-worker.cjs"), [], {
      serviceName: "Monorepo Local Agent",
      stdio: "ignore",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    this.child = child;
    child.on("exit", () => {
      if (this.child !== child) return;
      this.child = null;
      for (const request of this.requests.values()) request.controller.abort();
      this.requests.clear();
      for (const callback of this.pending.values())
        callback.reject(new Error("本地运行时退出；重新打开会话后可恢复历史"));
      this.pending.clear();
      if (this.closing) return;
      if (this.recoveryAttempts > 0) {
        this.emit({ type: "runtime-error", message: "本地运行时恢复失败，请重新启动桌面应用" });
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
      if (message.type === "result") {
        const callback = this.pending.get(id);
        this.pending.delete(id);
        if (message.error) callback?.reject(new Error(String(message.error)));
        else callback?.resolve(message.result);
      } else if (message.type === "task-error") {
        const { parentSessionId, taskId, operation, reason } = message;
        console.warn("Local delegated task error", { parentSessionId, taskId, operation, reason });
      } else if (message.type === "event") this.emit(message.event as DesktopEvent);
      else if (message.type === "request") {
        const abort = new AbortController();
        const method = String(message.method);
        const parsedMediaIdentity =
          method === "media" ? mediaRequestIdentitySchema.safeParse(message.payload) : undefined;
        if (parsedMediaIdentity && !parsedMediaIdentity.success) {
          child.postMessage({ type: "response", id, error: "媒体任务标识无效" });
          return;
        }
        const mediaIdentity = parsedMediaIdentity?.data;
        this.requests.set(id, {
          controller: abort,
          ...(mediaIdentity ? { cancel: () => this.cancelMedia(mediaIdentity) } : {}),
        });
        const request =
          method === "config"
            ? this.fetchApi(
                `/api/chat-server/local-inference/config?provider_id=${encodeURIComponent((message.payload as { providerId: string }).providerId)}&reasoning_effort=${encodeURIComponent((message.payload as { reasoningEffort: string }).reasoningEffort)}`,
                { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) },
              )
            : method === "media"
              ? this.fetchMedia(message.payload, abort.signal)
              : method === "web-search" || method === "plugins"
                ? this.fetchApi(
                    method === "plugins"
                      ? "/api/chat-server/local-inference/plugins/resolve"
                      : "/api/chat-server/local-inference/web-search",
                    {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(message.payload),
                      signal:
                        method === "plugins"
                          ? AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)])
                          : abort.signal,
                    },
                  )
                : Promise.reject(new Error("未知本地运行时请求"));
        void request
          .then(async (response) => {
            if (!response.ok) throw new Error(await rejectedResponseMessage(response));
            return response.json();
          })
          .then((result) => {
            if (this.child === child) child.postMessage({ type: "response", id, result });
          })
          .catch((error: unknown) => {
            if (this.child === child)
              child.postMessage({
                type: "response",
                id,
                error: error instanceof Error ? error.message : "无法取得模型配置",
              });
          })
          .finally(() => this.requests.delete(id));
      } else if (message.type === "inference") void this.inference(child, id, message.body);
      else if (message.type === "inference-cancel") {
        const request = this.requests.get(id);
        if (request?.cancel) {
          void request.cancel().catch((error: unknown) => {
            this.emit({
              type: "runtime-error",
              message: error instanceof Error ? `媒体任务取消确认失败：${error.message}` : "媒体任务取消确认失败",
            });
          });
        }
        request?.controller.abort();
      }
    });
  }
  private async fetchMedia(payload: unknown, signal: AbortSignal): Promise<Response> {
    const request = remoteMediaRequestSchema.parse(payload);
    const requestedPaths = [...new Set(request.input.reference_paths)];
    if (requestedPaths.length !== request.references.length) {
      throw new Error("本地媒体引用与模型请求不一致");
    }
    const references: Array<(typeof request.references)[number] & { uploadId: string }> = [];
    for (const [index, reference] of request.references.entries()) {
      const requestedPath = requestedPaths[index]!;
      const planned = await this.fetchApi("/api/chat-server/local-inference/media/references", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ownerRef: request.ownerRef, index, ...reference, path: requestedPath }),
        signal,
      });
      if (!planned.ok) throw new Error(await rejectedResponseMessage(planned));
      const plan = z
        .object({ uploadId: z.uuid(), uploadUrl: z.string().min(1), completed: z.boolean() })
        .parse(await planned.json());
      if (!plan.completed) {
        const handle = await open(reference.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size !== reference.sizeBytes) {
            throw new Error(`本地参考媒体 ${reference.path} 在上传前发生变化`);
          }
          const stream = Readable.toWeb(handle.createReadStream({ autoClose: false })) as ReadableStream<Uint8Array>;
          const uploaded = await this.fetchApi(plan.uploadUrl, {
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
      }
      references.push({ ...reference, path: requestedPath, uploadId: plan.uploadId });
    }
    const body = JSON.stringify({ ...request, references });
    let delayMs = 250;
    for (;;) {
      signal.throwIfAborted();
      try {
        const response = await this.fetchApi("/api/chat-server/local-inference/media", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          signal,
        });
        if (!(await isRetryableMediaResponse(response))) return response;
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (!classifyModelNetworkFailure(error)) throw error;
      }
      await waitForMediaReconnect(delayMs, signal);
      delayMs = Math.min(delayMs * 2, 5_000);
    }
  }
  private async cancelMedia(identity: z.infer<typeof mediaRequestIdentitySchema>): Promise<void> {
    const response = await this.fetchApi("/api/chat-server/local-inference/media/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(identity),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(await rejectedResponseMessage(response));
  }
  private async reopen() {
    this.spawn();
    if (this.openPayload !== null) await this.rawCall("open", this.openPayload);
  }
  async call<T = unknown>(method: string, payload?: unknown): Promise<T> {
    await this.recovery;
    if (this.closing) throw new Error("本地运行时正在关闭");
    if (!this.child) {
      if (this.recoveryAttempts > 0) throw new Error("本地运行时恢复失败，请重新启动桌面应用");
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
          reject(new Error("本地操作超时，请重启应用"));
        },
        method === "close" ? 10_000 : 180_000,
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
      child.postMessage({ type: "call", id, method, payload });
    });
  }
  private async inference(child: UtilityProcess, id: string, body: unknown) {
    const abort = new AbortController();
    this.requests.set(id, { controller: abort });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await this.fetchApi("/api/chat-server/local-inference/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      if (!response.ok) {
        const error = await rejectedInferenceError(response);
        if (this.child === child) {
          child.postMessage({ type: "inference-part", id, part: { type: "error", error } });
          child.postMessage({ type: "inference-end", id });
        }
        return;
      }
      if (!response.body) throw new IncompleteRelayStreamError("模型响应没有内容");
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let line = "";
      let lineBytes = 0;
      records: for (;;) {
        const next = await reader.read();
        if (next.done) throw new IncompleteRelayStreamError("模型响应中断，请重新发起请求");
        const chunk = next.value;
        for (let offset = 0; offset < chunk.length;) {
          const newline = chunk.indexOf(10, offset);
          const end = newline < 0 ? chunk.length : newline;
          lineBytes += end - offset;
          if (lineBytes >= inferenceRecordMaxBytes) throw new Error("模型响应记录超过大小限制");
          line += decoder.decode(chunk.subarray(offset, end), { stream: newline < 0 });
          if (newline < 0) break;
          if (line.trim()) {
            const part: { type: string } = JSON.parse(line);
            if (this.child === child) child.postMessage({ type: "inference-part", id, part });
            if (part.type === "finish" || part.type === "error") break records;
          }
          line = "";
          lineBytes = 0;
          offset = newline + 1;
        }
      }
      if (this.child === child) child.postMessage({ type: "inference-end", id });
    } catch (error) {
      if (this.child === child) {
        child.postMessage({
          type: "inference-part",
          id,
          part: {
            type: "error",
            error: safeInferenceError(
              abort.signal.aborted
                ? null
                : error instanceof IncompleteRelayStreamError
                  ? "incomplete_stream"
                  : classifyModelNetworkFailure(error),
            ),
          },
        });
        child.postMessage({ type: "inference-end", id });
      }
    } finally {
      abort.abort();
      await reader?.cancel().catch(() => undefined);
      this.requests.delete(id);
    }
  }
  async close() {
    this.closing = true;
    for (const request of this.requests.values()) request.controller.abort();
    await this.recovery?.catch(() => undefined);
    const child = this.child;
    try {
      if (child) await this.rawCall("close");
    } finally {
      this.openPayload = null;
      child?.kill();
    }
  }
}
