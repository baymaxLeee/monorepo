const CONTEXT_WINDOW_CODES = new Set(["context_length_exceeded", "context_window_exceeded", "context_window_overflow"]);

export const requestTooLarge = {
  code: "model_request_too_large",
  reason: "context",
  retryable: false,
  message: "模型请求体过大（HTTP 413），请减少附件或缩短上下文",
} as const;

export function isRequestTooLarge(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (
    ("statusCode" in error && error.statusCode === 413) || ("code" in error && error.code === requestTooLarge.code)
  );
}

/** The provider already emitted semantic output before this failure. */
export class CommittedModelStreamError extends Error {}

/** Typed provider overflow classifier. Ordinary HTTP 400s and slow responses
 * are not compaction evidence. */
export function isContextWindowExceeded(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || error instanceof CommittedModelStreamError || seen.has(error)) return false;
  seen.add(error);
  if (typeof error !== "object") return false;
  const candidate = error as Record<string, unknown>;
  if (isRequestTooLarge(candidate)) return true;
  if (candidate.name === "ContextWindowExceededError") return true;
  if (typeof candidate.code === "string" && CONTEXT_WINDOW_CODES.has(candidate.code.toLowerCase())) return true;
  if (typeof candidate.reason === "string" && CONTEXT_WINDOW_CODES.has(candidate.reason.toLowerCase())) return true;
  if (isContextWindowExceeded(candidate.data, seen)) return true;
  if (isContextWindowExceeded(candidate.error, seen)) return true;
  return isContextWindowExceeded(candidate.cause, seen);
}

export class ContextCompactionIneffectiveError extends Error {
  readonly name = "ContextCompactionIneffectiveError";
}
