import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";

import { remoteMediaResultSchema } from "@repo/platform-client/tools";
import {
  classifyModelNetworkFailure,
  modelTransportFailure,
  TurnPreparationRejectedError,
  type ResolvedTurnPluginSnapshot,
  validateResolvedSnapshot,
  webSearchOutputSchema,
} from "@repo/runtime-core";

import { modelConfigSchema } from "../contracts/inference.generated";
import { holdRuntimeDirectory } from "./runtime-home";
import { platformModelCall } from "./runtime/local-model";
import { LocalSessionManager } from "./runtime/session-manager";
import { executeSessionCommand } from "./session-commands";
import {
  openSettings,
  type HostMessage,
  type PlatformRequest,
  type TransportResponse,
  type WorkerCall,
  type WorkerMessage,
  type WorkerResult,
} from "./worker-protocol";

if (!process.send) throw new Error("Local runtime requires an IPC channel");
const send = (message: WorkerMessage) => {
  if (process.connected) process.send!(message);
};
let release: (() => void) | undefined;
const pending = new Map<string, (message: TransportResponse) => void>();
const callModel = platformModelCall(
  (providerId, binding, body, signal) =>
    new Promise<Response>((resolve, reject) => {
      signal?.throwIfAborted();
      const id = randomUUID();
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      let ready: (() => void) | undefined;
      function cleanup() {
        pending.delete(id);
        signal?.removeEventListener("abort", cancel);
        ready?.();
      }
      function cancel() {
        cleanup();
        send({ type: "request-cancel", id });
        const error = signal?.reason ?? new DOMException("请求已取消", "AbortError");
        if (stream) stream.error(error);
        else reject(error);
      }
      signal?.addEventListener("abort", cancel, { once: true });
      pending.set(id, (frame) => {
        if (frame.type !== "model-response") return;
        if ("failure" in frame) {
          const safe = modelTransportFailure(
            classifyModelNetworkFailure({ retryable: true, reason: frame.failure, code: "model_connection_failed" }),
          );
          const error = Object.assign(new Error(safe.message), safe);
          if (stream) stream.error(error);
          else reject(error);
          cleanup();
          return;
        }
        if ("status" in frame) {
          const headers = new Headers();
          if (typeof frame.contentType === "string") headers.set("content-type", frame.contentType);
          if (typeof frame.retryAfter === "string") headers.set("retry-after", frame.retryAfter);
          if (!frame.body) cleanup();
          resolve(
            new Response(
              frame.body
                ? new ReadableStream<Uint8Array>({
                    start(c) {
                      stream = c;
                    },
                    pull() {
                      return new Promise<void>((ack) => {
                        ready = ack;
                        send({ type: "model-read", id });
                      });
                    },
                    cancel() {
                      cleanup();
                      send({ type: "request-cancel", id });
                    },
                  })
                : null,
              { status: frame.status, headers },
            ),
          );
          return;
        }
        if (frame.done) {
          stream?.close();
          cleanup();
          return;
        }
        stream?.enqueue(frame.value);
        ready?.();
      });
      send({ type: "model-start", id, providerId, binding, body });
    }),
);
let runtime: LocalSessionManager | null = null;
let shutdown: Promise<void> | undefined;
function closeWorker() {
  return (shutdown ??= (async () => {
    try {
      await runtime?.close();
    } finally {
      runtime = null;
      release?.();
      release = undefined;
    }
  })());
}
process.once("disconnect", () => {
  void closeWorker().finally(() => process.exit(1));
});

function request(request: PlatformRequest, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const id = randomUUID();
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const cancel = () => {
    if (!pending.delete(id)) return;
    reject(new Error("请求已取消"));
    send({ type: "request-cancel", id });
  };
  pending.set(id, (frame) => {
    if (frame.type !== "response") return;
    pending.delete(id);
    if ("result" in frame) resolve(frame.result);
    else if (typeof frame.capabilityStatus === "number")
      reject(TurnPreparationRejectedError.forCapabilityResponse(frame.capabilityStatus, frame.error));
    else reject(new Error(frame.error));
  });
  signal?.addEventListener("abort", cancel, { once: true });
  send({ type: "request", id, ...request });
  return promise.finally(() => signal?.removeEventListener("abort", cancel));
}
async function dispatch(call: WorkerCall): Promise<WorkerResult> {
  const { id, method } = call;
  if (method === "open") {
    if (shutdown) throw new Error("本地运行时正在关闭");
    if (runtime || release) throw new Error("运行时已打开");
    const settings = openSettings.parse(call.payload);
    mkdirSync(settings.directory, { recursive: true, mode: 0o700 });
    if (realpathSync(settings.directory) !== settings.directory) throw new Error("本地分区不能使用符号链接");
    release = holdRuntimeDirectory(settings.directory);
    try {
      runtime = new LocalSessionManager({
        ...settings,
        config: async (providerId, reasoningEffort, signal) => {
          const config = modelConfigSchema.safeParse(
            await request({ method: "config", payload: { providerId } }, signal),
          );
          if (!config.success) throw new TurnPreparationRejectedError("本地推理配置无效");
          return { ...config.data, reasoningEffort };
        },
        resolvePlugins: async (activations, signal) => {
          const snapshot = (await request(
            { method: "plugins", payload: { activations } },
            signal,
          )) as ResolvedTurnPluginSnapshot;
          try {
            validateResolvedSnapshot(snapshot);
          } catch {
            throw new TurnPreparationRejectedError("平台插件配置无效");
          }
          return snapshot;
        },
        webSearch: async (input, signal) =>
          webSearchOutputSchema.parse(await request({ method: "web-search", payload: input }, signal)),
        media: async (input, signal) =>
          remoteMediaResultSchema.parse(await request({ method: "media", payload: input }, signal)),
        call: callModel,
        emit: (event) => send({ type: "event", event }),
        reportTaskError: (error, context) =>
          send({ type: "task-error", ...context, reason: classifyModelNetworkFailure(error) }),
      });
    } catch (error) {
      release();
      release = undefined;
      throw error;
    }
    return { type: "result", id, method, result: null };
  }
  if (method === "close") {
    if (call.payload !== undefined) throw new Error("无效的本地关闭请求");
    await closeWorker();
    return { type: "result", id, method, result: null };
  }
  if (!runtime || shutdown) throw new Error("请先登录并选择有效工作区");
  const result = await executeSessionCommand(runtime, call);
  return { type: "result", id, method, result } as WorkerResult;
}

process.on("message", (message: HostMessage) => {
  if (message.type === "call") {
    void dispatch(message).then(send, (error: unknown) =>
      send({
        type: "result",
        id: message.id,
        error: error instanceof Error ? error.message : "本地操作失败",
      }),
    );
  } else pending.get(message.id)?.(message);
});
