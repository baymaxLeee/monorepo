import type {
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from "@ai-sdk/provider";
import { APICallError, StreamProviderError } from "ai";

import {
  CommittedModelStreamError,
  isContextWindowExceeded,
  isRequestTooLarge,
  requestTooLarge,
} from "../../../context/overflow.js";

export const MODEL_STREAM_RETRIES = 5;

export type ModelNetworkFailureReason =
  | "dns"
  | "timeout"
  | "connection_reset"
  | "incomplete_stream"
  | "provider_unavailable";

export interface ModelRetryEvent {
  state: "retrying" | "recovered" | "failed";
  attempt: number;
  maxAttempts: typeof MODEL_STREAM_RETRIES;
  reason: ModelNetworkFailureReason;
}

export interface ModelStreamRetryPolicy {
  readonly middleware: LanguageModelV4Middleware;
}

interface RetryableShape {
  retryable?: unknown;
  isRetryable?: unknown;
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  cause?: unknown;
  message?: unknown;
  name?: unknown;
  reason?: unknown;
  responseHeaders?: unknown;
  retryAfterMs?: unknown;
}

const NETWORK_FAILURE_REASONS = new Set<ModelNetworkFailureReason>([
  "dns",
  "timeout",
  "connection_reset",
  "incomplete_stream",
  "provider_unavailable",
]);
const DNS_ERROR_CODES = new Set(["EAI_AGAIN", "ENOTFOUND"]);
const TIMEOUT_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);
const RESET_ERROR_CODES = new Set(["ECONNRESET", "ENETRESET", "EPIPE", "UND_ERR_SOCKET"]);
const UNAVAILABLE_ERROR_CODES = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETDOWN", "ENETUNREACH"]);

function statusFailure(status: unknown): ModelNetworkFailureReason | null {
  if (status === 408) return "timeout";
  return typeof status === "number" && (status === 409 || status === 429 || status >= 500)
    ? "provider_unavailable"
    : null;
}

/** Reduces provider and transport failures to a small, non-sensitive retry
 * vocabulary. Raw URLs, hostnames, request ids and provider messages never
 * leave the boundary that observed the failure. */
export function classifyModelNetworkFailure(
  error: unknown,
  seen = new Set<unknown>(),
): ModelNetworkFailureReason | null {
  if (error == null || seen.has(error)) return null;
  seen.add(error);
  if (error instanceof DOMException && error.name === "AbortError") return null;
  if (typeof error !== "object" && typeof error !== "string") return null;

  const candidate = (typeof error === "object" ? error : { message: error }) as RetryableShape;
  const explicitRetryable =
    APICallError.isInstance(error) || StreamProviderError.isInstance(error)
      ? error.isRetryable
      : typeof candidate.retryable === "boolean"
        ? candidate.retryable
        : typeof candidate.isRetryable === "boolean"
          ? candidate.isRetryable
          : undefined;
  if (explicitRetryable === false) return null;
  if (
    (typeof candidate.statusCode === "number" && candidate.statusCode >= 400) ||
    (typeof candidate.status === "number" && candidate.status >= 400)
  ) {
    const reason = statusFailure(candidate.statusCode) ?? statusFailure(candidate.status);
    if (reason) return reason;
    return null;
  }
  if (
    typeof candidate.reason === "string" &&
    NETWORK_FAILURE_REASONS.has(candidate.reason as ModelNetworkFailureReason)
  )
    return candidate.reason as ModelNetworkFailureReason;
  const code = typeof candidate.code === "string" ? candidate.code.toUpperCase() : "";
  if (DNS_ERROR_CODES.has(code)) return "dns";
  if (TIMEOUT_ERROR_CODES.has(code)) return "timeout";
  if (RESET_ERROR_CODES.has(code)) return "connection_reset";
  if (UNAVAILABLE_ERROR_CODES.has(code)) return "provider_unavailable";
  if (candidate.name === "TimeoutError") return "timeout";
  if (candidate.cause !== undefined) {
    const reason = classifyModelNetworkFailure(candidate.cause, seen);
    if (reason) return reason;
  }
  const message = typeof candidate.message === "string" ? candidate.message : "";
  if (
    /incomplete (?:provider )?stream|incomplete[_ ]chunked|stream (?:ended|disconnected).*before|ended without/i.test(
      message,
    )
  )
    return "incomplete_stream";
  if (/\b(?:ENOTFOUND|EAI_AGAIN)\b|getaddrinfo|dns/i.test(message)) return "dns";
  if (
    /\b(?:ECONNABORTED|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)\b|timed? ?out|timeout/i.test(message)
  )
    return "timeout";
  if (
    /\b(?:ECONNRESET|ENETRESET|EPIPE|UND_ERR_SOCKET)\b|socket (?:closed|hang up)|connection (?:closed|lost|reset|terminated)/i.test(
      message,
    )
  )
    return "connection_reset";
  if (
    /\b(?:ECONNREFUSED|EHOSTUNREACH|ENETDOWN|ENETUNREACH)\b|fetch failed|network error|service unavailable|server busy|overloaded/i.test(
      message,
    )
  )
    return "provider_unavailable";
  return explicitRetryable === true || error instanceof TypeError ? "provider_unavailable" : null;
}

const NETWORK_FAILURE_MESSAGES: Record<ModelNetworkFailureReason, string> = {
  dns: "模型服务域名解析失败",
  timeout: "模型连接超时",
  connection_reset: "模型连接被重置",
  incomplete_stream: "模型响应流提前中断",
  provider_unavailable: "模型服务暂时不可用",
};

export function modelTransportFailure(reason: ModelNetworkFailureReason | null) {
  return reason
    ? ({ code: "model_connection_failed", message: NETWORK_FAILURE_MESSAGES[reason], retryable: true, reason } as const)
    : ({
        code: "model_stream_interrupted",
        message: "模型响应协议错误，请重新发送消息",
        retryable: false,
        reason: "protocol",
      } as const);
}

/** Preserve the SDK retry decision without publishing provider bodies or headers. */
export function modelProviderFailure(error: unknown) {
  // Committed output prevents replay, but the final diagnosis still describes its cause.
  const cause = error instanceof CommittedModelStreamError ? error.cause : error;
  if (isRequestTooLarge(cause)) return requestTooLarge;
  if (isContextWindowExceeded(cause)) {
    return {
      code: "context_length_exceeded",
      reason: "context",
      retryable: false,
      message: "模型上下文超出窗口",
    } as const;
  }
  if (!APICallError.isInstance(error) && !StreamProviderError.isInstance(error)) return;
  // A gateway refusal already carries its public code and message.
  if (APICallError.isInstance(error) && "code" in error) return;
  if (error.isRetryable) return modelTransportFailure(classifyModelNetworkFailure(error) ?? "provider_unavailable");
  const status = error.statusCode;
  const reason =
    status === 403
      ? "模型服务拒绝访问，请检查模型权限"
      : status === 401
        ? "模型服务认证失败，请检查服务配置"
        : status === 404
          ? "模型服务未找到请求的资源，请检查模型配置"
          : "模型服务拒绝了请求";
  const message =
    status && Number.isInteger(status) && status >= 400 && status < 600
      ? `${reason}（HTTP ${status}）。`
      : reason + "。";
  return { code: "model_request_rejected", reason: "request", retryable: false, message } as const;
}

export function isRetryableNetworkError(error: unknown): boolean {
  return classifyModelNetworkFailure(error) !== null;
}

function retryAfterMs(error: unknown, seen = new Set<unknown>()): number | undefined {
  if (!error || typeof error !== "object" || seen.has(error)) return undefined;
  seen.add(error);
  const candidate = error as RetryableShape;
  if (
    typeof candidate.retryAfterMs === "number" &&
    Number.isFinite(candidate.retryAfterMs) &&
    candidate.retryAfterMs >= 0
  ) {
    return candidate.retryAfterMs;
  }
  if (candidate.responseHeaders && typeof candidate.responseHeaders === "object") {
    const entry = Object.entries(candidate.responseHeaders as Record<string, unknown>).find(
      ([name]) => name.toLowerCase() === "retry-after",
    )?.[1];
    if (typeof entry === "string") {
      const seconds = Number(entry);
      if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
      const deadline = Date.parse(entry);
      if (Number.isFinite(deadline)) return Math.max(0, deadline - Date.now());
    }
  }
  return retryAfterMs(candidate.cause, seen);
}

export function waitForTransientRetry(attempt: number, signal?: AbortSignal, error?: unknown): Promise<void> {
  signal?.throwIfAborted();
  const base = 200 * 2 ** (attempt - 1);
  const delay = retryAfterMs(error) ?? Math.round(base * (0.9 + Math.random() * 0.2));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delay);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function createModelStreamRetryPolicy(options: {
  signal?: AbortSignal;
  emit(event: ModelRetryEvent): void;
  wait?: (attempt: number, signal?: AbortSignal, error?: unknown) => Promise<void>;
}): ModelStreamRetryPolicy {
  return {
    /** Owns the complete retry boundary. AI SDK streamRetries must stay unset:
     * it buffers tool input and can replay a sample after semantic output. */
    middleware: {
      specificationVersion: "v4",
      async wrapStream({ doStream }) {
        let retryCount = 0;
        let retryActive = false;
        let retryReason: ModelNetworkFailureReason = "provider_unavailable";
        const localAbort = new AbortController();
        const signal = options.signal ? AbortSignal.any([options.signal, localAbort.signal]) : localAbort.signal;
        const emit = (state: ModelRetryEvent["state"]) =>
          options.emit({
            state,
            attempt: retryCount,
            maxAttempts: MODEL_STREAM_RETRIES,
            reason: retryReason,
          });
        const failActiveRetry = () => {
          if (!retryActive) return;
          retryActive = false;
          emit("failed");
        };
        const scheduleRetry = async (error: unknown): Promise<boolean> => {
          const failure = classifyModelNetworkFailure(error);
          if (!failure) {
            failActiveRetry();
            return false;
          }
          retryReason = failure;
          if (retryCount >= MODEL_STREAM_RETRIES) {
            failActiveRetry();
            return false;
          }
          retryCount++;
          retryActive = true;
          emit("retrying");
          await (options.wait ?? waitForTransientRetry)(retryCount, signal, error);
          return true;
        };
        const openAttempt = async (): Promise<LanguageModelV4StreamResult> => {
          while (true) {
            signal.throwIfAborted();
            try {
              return await doStream();
            } catch (error) {
              if (!(await scheduleRetry(error))) throw error;
            }
          }
        };

        const initial = await openAttempt();
        let reader = initial.stream.getReader();
        let cancelled = false;
        const stream = new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            const pump = async () => {
              let committed = false;
              let finished = false;
              let prelude: LanguageModelV4StreamPart[] = [];
              const failStream = (error: unknown) => {
                failActiveRetry();
                if (committed && isContextWindowExceeded(error)) {
                  controller.error(
                    new CommittedModelStreamError(error instanceof Error ? error.message : "模型上下文超出窗口", {
                      cause: error,
                    }),
                  );
                } else {
                  controller.error(error);
                }
              };
              const resetAttempt = () => {
                committed = false;
                finished = false;
                prelude = [];
              };
              const flushPrelude = () => {
                for (const part of prelude) controller.enqueue(part);
                prelude = [];
              };
              const recover = () => {
                if (!retryActive) return;
                retryActive = false;
                emit("recovered");
              };
              const replaceAttempt = async (error: unknown): Promise<boolean> => {
                await reader.cancel(error).catch(() => undefined);
                if (!(await scheduleRetry(error))) return false;
                const next = await openAttempt();
                reader = next.stream.getReader();
                resetAttempt();
                return true;
              };

              while (!cancelled) {
                let next: Awaited<ReturnType<typeof reader.read>>;
                try {
                  next = await reader.read();
                } catch (error) {
                  if (cancelled) return;
                  if (!committed && (await replaceAttempt(error))) continue;
                  failStream(error);
                  return;
                }
                if (next.done) {
                  if (!finished) {
                    const error = {
                      code: "INCOMPLETE_STREAM",
                      reason: "incomplete_stream",
                      retryable: true,
                    };
                    if (!committed && (await replaceAttempt(error))) continue;
                    failActiveRetry();
                    controller.error(error);
                    return;
                  }
                  flushPrelude();
                  failActiveRetry();
                  controller.close();
                  return;
                }
                const part = next.value;
                // Prelude can be replaced by a fresh attempt. Every other part
                // commits the attempt and must be observable without buffering.
                if (!committed && part.type === "ping") continue;
                if (!committed && (part.type === "stream-start" || part.type === "response-metadata")) {
                  prelude = [...prelude.filter((candidate) => candidate.type !== part.type), part];
                  continue;
                }
                if (part.type === "error") {
                  if (!committed && (await replaceAttempt(part.error))) continue;
                  failStream(part.error);
                  return;
                }
                if (part.type === "finish") finished = true;
                if (!committed) {
                  flushPrelude();
                  committed = true;
                  recover();
                }
                controller.enqueue(part);
              }
            };
            void pump().catch((error) => {
              if (!cancelled) controller.error(error);
            });
          },
          async cancel(reason) {
            cancelled = true;
            localAbort.abort(reason);
            await reader.cancel(reason).catch(() => undefined);
          },
        });
        return { ...initial, stream };
      },
    },
  };
}

export async function retryTransientNetwork<T>(
  operation: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    shouldRetry?: (error: unknown) => boolean;
    wait?: (attempt: number, signal?: AbortSignal, error?: unknown) => Promise<void>;
    maxRetries?: number;
  } = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? MODEL_STREAM_RETRIES;
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxRetries || !(options.shouldRetry ?? isRetryableNetworkError)(error)) throw error;
      await (options.wait ?? waitForTransientRetry)(attempt + 1, options.signal, error);
    }
  }
}
