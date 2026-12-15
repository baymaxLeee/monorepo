import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";

import { remoteMediaResultSchema } from "@repo/platform-client/tools";
import {
  classifyModelNetworkFailure,
  assembleInstructions,
  modelTransportFailure,
  TurnPreparationRejectedError,
  type ResolvedTurnPluginSnapshot,
  validateResolvedSnapshot,
  webSearchOutputSchema,
} from "@repo/runtime-core";
import { z } from "zod";

import { stopLocalTurn } from "../contracts/app-server.generated";
import { modelConfigSchema } from "../contracts/inference.generated";
import { appToolCall, cancelAppCall } from "./local-app-call";
import {
  historyRequest,
  interactionResponseRequest,
  messageReference,
  messageTargetRequest,
  delegatedTaskStreamRequest,
  delegatedTaskStreamSubscription,
  parseLocalUserMessageParts,
} from "./local-user-message";
import { holdRuntimeDirectory } from "./runtime-home";
import { importAttachmentRequest, workspaceFileRequest } from "./runtime/attachments";
import { platformModelCall } from "./runtime/local-model";
import { LocalSessionManager } from "./runtime/session-manager";

if (!process.send) throw new Error("Local runtime requires an IPC channel");
const send = (message: object) => {
  if (process.connected) process.send!(message);
};
let release: (() => void) | undefined;
const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
const responses = new Map<string, (message: Record<string, unknown>) => void>();
const callModel = platformModelCall(
  (providerId, binding, body, signal) =>
    new Promise<Response>((resolve, reject) => {
      signal?.throwIfAborted();
      const id = randomUUID();
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      let ready: (() => void) | undefined;
      function cleanup() {
        responses.delete(id);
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
      responses.set(id, (frame) => {
        if (frame.failure) {
          const safe = modelTransportFailure(
            classifyModelNetworkFailure({ retryable: true, reason: frame.failure, code: "model_connection_failed" }),
          );
          const error = Object.assign(new Error(safe.message), safe);
          if (stream) stream.error(error);
          else reject(error);
          cleanup();
          return;
        }
        if (typeof frame.status === "number") {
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
        stream?.enqueue(frame.value as Uint8Array);
        ready?.();
      });
      send({ type: "model-start", id, providerId, binding, body });
    }),
);
let runtime: LocalSessionManager | null = null;
let closing = false;
process.once("disconnect", () => {
  closing = true;
  void runtime?.close().finally(() => process.exit(1));
  if (!runtime) process.exit(1);
});

function request(method: string, payload: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const id = randomUUID();
  const cancel = () => {
    pending.get(id)?.reject(new Error("请求已取消"));
    pending.delete(id);
    send({ type: "request-cancel", id });
  };
  const result = new Promise<unknown>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    signal?.addEventListener("abort", cancel, { once: true });
    send({ type: "request", id, method, payload });
  });
  return result.finally(() => signal?.removeEventListener("abort", cancel));
}
const idSchema = z.string().uuid();
const fileSchema = z.strictObject({ id: idSchema, path: z.string().max(4096) });
const authorizationModeSchema = z.enum(["ask-for-approval", "risk-based-approval", "full-access"]);

async function dispatch(method: string, payload: unknown) {
  if (method === "open") {
    closing = true;
    if (runtime || release) throw new Error("运行时已打开");
    const settings = z
      .object({
        directory: z.string(),
        principalId: z.string().min(1),
        controlDirectories: z.array(z.string()).min(1),
        supervisor: z.string(),
        executable: z.string(),
        fileWorker: z.string(),
      })
      .parse(payload);
    mkdirSync(settings.directory, { recursive: true, mode: 0o700 });
    if (realpathSync(settings.directory) !== settings.directory) throw new Error("本地分区不能使用符号链接");
    release = holdRuntimeDirectory(settings.directory);
    runtime = new LocalSessionManager({
      ...settings,
      config: async (providerId, reasoningEffort, signal) => {
        const config = modelConfigSchema.safeParse(await request("config", { providerId }, signal));
        if (!config.success) throw new TurnPreparationRejectedError("本地推理配置无效");
        return { ...config.data, reasoningEffort, instructions: assembleInstructions({ memories: [] }) };
      },
      resolvePlugins: async (activations, signal) => {
        const snapshot = (await request("plugins", { activations }, signal)) as ResolvedTurnPluginSnapshot;
        try {
          validateResolvedSnapshot(snapshot);
        } catch {
          throw new TurnPreparationRejectedError("平台插件配置无效");
        }
        return snapshot;
      },
      webSearch: async (input, signal) => webSearchOutputSchema.parse(await request("web-search", input, signal)),
      media: async (input, signal) => remoteMediaResultSchema.parse(await request("media", input, signal)),
      call: callModel,
      emit: (event) => send({ type: "event", event }),
      reportTaskError: (error, context) =>
        send({ type: "task-error", ...context, reason: classifyModelNetworkFailure(error) }),
    });
    closing = false;
    return null;
  }
  if (method === "close") {
    closing = true;
    await runtime?.close();
    runtime = null;
    release?.();
    release = undefined;
    return null;
  }
  if (!runtime || closing) throw new Error("请先登录并选择有效工作区");
  switch (method) {
    case "list":
      return runtime.store.list(
        z
          .strictObject({
            workspace: z.string().min(1).max(4096).optional(),
            cursor: z.strictObject({ updatedAt: z.iso.datetime(), id: idSchema }).optional(),
          })
          .parse(payload),
      );
    case "projects":
      return runtime.store.projects();
    case "create": {
      const p = z
        .strictObject({
          workspace: z.string().min(1).max(4096),
          providerId: z.string().min(1).max(32),
          reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
          authorizationMode: authorizationModeSchema,
          pluginActivations: z
            .array(
              z
                .strictObject({
                  origin: z.literal("local").optional(),
                  pluginId: z
                    .string()
                    .min(3)
                    .max(129)
                    .regex(/^[a-z0-9._-]+@[a-z0-9._-]+$/),
                  bindings: z
                    .record(
                      z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
                      z
                        .string()
                        .min(1)
                        .max(256)
                        .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
                    )
                    .optional(),
                })
                .strict(),
            )
            .max(16),
        })
        .parse(payload);
      return runtime.create(p.workspace, p.providerId, p.reasoningEffort, p.authorizationMode, p.pluginActivations);
    }
    case "workspaceFilePath": {
      const { id, path } = workspaceFileRequest.parse(payload);
      return runtime.workspaceFilePath(id, path);
    }
    case "importAttachment": {
      const { id, filename, bytes } = importAttachmentRequest.parse(payload);
      return runtime.importAttachment(id, filename, bytes);
    }
    case "callAppTool": {
      const p = appToolCall.parse(payload);
      return runtime.callAppTool(p.id, p.requestId, p.toolCallId, p.name, p.args);
    }
    case "cancelAppCall": {
      const p = cancelAppCall.parse(payload);
      runtime.cancelAppCall(p.id, p.requestId);
      return null;
    }
    case "openStream":
      return runtime.openStream(idSchema.parse(payload));
    case "get": {
      const { id } = z.strictObject({ id: idSchema, cursor: z.string().min(1).max(128).optional() }).parse(payload);
      return runtime.store.snapshot(id);
    }
    case "openDelegatedTaskStream": {
      const p = delegatedTaskStreamRequest.parse(payload);
      return runtime.openDelegatedTaskStream(p.id, p.taskId, p.parentSessionId);
    }
    case "closeDelegatedTaskStream": {
      runtime.closeDelegatedTaskStream(delegatedTaskStreamSubscription.parse(payload));
      return null;
    }
    case "listFeedback":
      return runtime.listFeedback(idSchema.parse(payload));
    case "setFeedback": {
      const p = messageTargetRequest.extend({ rating: z.enum(["up", "down"]).nullable() }).parse(payload);
      return runtime.setFeedback(p.id, p.target, p.rating);
    }
    case "forkSession": {
      const p = messageTargetRequest.parse(payload);
      return runtime.forkSession(p.id, p.target);
    }
    case "changeHistory": {
      const p = historyRequest.parse(payload);
      await runtime.changeHistory(p.id, p.expectedLeaf, p.action, p.clientCapabilities);
      return null;
    }
    case "send": {
      const p = z
        .strictObject({
          id: idSchema,
          messageId: idSchema,
          parts: z.unknown(),
          clientCapabilities: z.strictObject({ uiAgent: z.literal("ui-sdk").optional() }).optional(),
        })
        .parse(payload);
      return runtime.send(p.id, parseLocalUserMessageParts(p.parts), p.messageId, p.clientCapabilities);
    }
    case "submitInteractionResponse": {
      const p = interactionResponseRequest.parse(payload);
      return runtime.submitInteractionResponse(p.id, p.command);
    }
    case "submitRunInput": {
      const p = z
        .strictObject({
          id: idSchema,
          expectedTurnId: messageReference,
          messageId: idSchema,
          parts: z.unknown().transform(parseLocalUserMessageParts),
          mode: z.enum(["follow-up", "next-turn"]),
        })
        .parse(payload);
      return runtime.submitRunInput(p.id, p.expectedTurnId, p.parts, p.messageId, p.mode);
    }
    case "setAuthorizationMode": {
      const p = z
        .strictObject({
          id: idSchema,
          authorizationMode: authorizationModeSchema,
        })
        .parse(payload);
      await runtime.setAuthorizationMode(p.id, p.authorizationMode);
      return null;
    }
    case "setModelBinding": {
      const p = z
        .strictObject({
          id: idSchema,
          providerId: z.string().min(1).max(32),
          reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
        })
        .parse(payload);
      await runtime.setModelBinding(p.id, p.providerId, p.reasoningEffort);
      return null;
    }
    case "stop": {
      const { id, expectedTurnId } = stopLocalTurn.parse(payload);
      await runtime.stop(id, "user-cancelled", expectedTurnId);
      return null;
    }
    case "discardEmpty":
      return runtime.discardEmpty(idSchema.parse(payload));
    case "remove":
      await runtime.remove(idSchema.parse(payload));
      return null;
    case "listFiles":
    case "readFile": {
      const p = fileSchema.parse(payload);
      return runtime.file(p.id, { operation: method === "listFiles" ? "list" : "read", path: p.path });
    }
    case "writeFile": {
      const p = fileSchema
        .extend({ content: z.string().max(2 * 1024 * 1024), expectedHash: z.string().max(64).nullable() })
        .parse(payload);
      return runtime.file(p.id, { operation: "write", path: p.path, content: p.content, expectedHash: p.expectedHash });
    }
    default:
      throw new Error("未知本地能力");
  }
}
process.on("message", (data: Record<string, unknown>) => {
  if (data.type === "response") {
    const callback = pending.get(String(data.id));
    pending.delete(String(data.id));
    if (typeof data.capabilityStatus === "number")
      callback?.reject(TurnPreparationRejectedError.forCapabilityResponse(data.capabilityStatus, String(data.error)));
    else if (data.error) callback?.reject(new Error(String(data.error)));
    else callback?.resolve(data.result);
  } else if (data.type === "model-response") {
    responses.get(String(data.id))?.(data);
  } else if (data.type === "call") {
    void dispatch(String(data.method), data.payload)
      .then((result) => send({ type: "result", id: data.id, result }))
      .catch((error: unknown) =>
        send({
          type: "result",
          id: data.id,
          error: error instanceof Error ? error.message : "本地操作失败",
        }),
      );
  }
});
