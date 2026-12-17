import { APICallError, StreamProviderError } from "ai";
export type ModelNetworkFailureReason =
  | "dns"
  | "timeout"
  | "connection_reset"
  | "incomplete_stream"
  | "provider_unavailable";

export interface RetryableShape {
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

const NETWORK_FAILURE_REASONS: ReadonlySet<string> = new Set<ModelNetworkFailureReason>([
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
  "UND_ERR_BODY_TIMEOUT",
]);
const RESET_ERROR_CODES = new Set(["ECONNRESET", "ENETRESET", "EPIPE", "UND_ERR_SOCKET"]);
const UNAVAILABLE_ERROR_CODES = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETDOWN", "ENETUNREACH"]);

function isNetworkReason(value: unknown): value is ModelNetworkFailureReason {
  return typeof value === "string" && NETWORK_FAILURE_REASONS.has(value);
}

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
  if (explicitRetryable === false) {
    // The relay replaces native socket codes before the SDK wraps a failed body read.
    // Only its typed diagnosis survives this boundary. A validation error may quote arbitrary input.
    if (
      APICallError.isInstance(error) &&
      error.statusCode != null &&
      error.statusCode >= 200 &&
      error.statusCode < 300
    ) {
      const relay = error.cause as RetryableShape | undefined;
      if (relay?.code === "model_connection_failed" && relay.retryable === true && isNetworkReason(relay.reason))
        return relay.reason;
    }
    return null;
  }
  if (
    (typeof candidate.statusCode === "number" && candidate.statusCode >= 400) ||
    (typeof candidate.status === "number" && candidate.status >= 400)
  ) {
    const reason = statusFailure(candidate.statusCode) ?? statusFailure(candidate.status);
    if (reason) return reason;
    return null;
  }
  if (isNetworkReason(candidate.reason)) return candidate.reason;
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
