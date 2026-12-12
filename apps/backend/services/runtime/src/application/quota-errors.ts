import type { InferenceRelayError } from "./inference/generated/inference.js";

type QuotaFailure = Pick<Extract<InferenceRelayError, { reason: "quota" }>, "code" | "message">;
type ErrorShape = {
  cause?: unknown;
  code?: unknown;
  data?: unknown;
  message?: unknown;
  responseBody?: unknown;
};

type QuotaProblem = {
  code?: unknown;
  balance?: { usedTokens?: unknown; limitTokens?: unknown; remainingTokens?: unknown; reservedTokens?: unknown } | null;
};

function problemFrom(value: unknown): QuotaProblem | null {
  if (!value || typeof value !== "object") return null;
  return value as QuotaProblem;
}

function problemFromBody(value: unknown): QuotaProblem | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    return problemFrom(JSON.parse(value));
  } catch {
    return null;
  }
}

export function quotaFailure(error: unknown, seen = new Set<unknown>()): QuotaFailure | null {
  if (!error || seen.has(error)) return null;
  seen.add(error);
  const candidate = (typeof error === "object" ? error : { message: error }) as ErrorShape;
  const problems = [problemFrom(candidate.data), problemFromBody(candidate.responseBody), problemFrom(candidate)];
  for (const problem of problems) {
    if (problem?.code === "USER_TOKEN_QUOTA_UNAVAILABLE")
      return { code: problem.code, message: "暂时无法获取 AI token 额度，请稍后重试。" };
    if (problem?.code !== "USER_TOKEN_QUOTA_EXCEEDED") continue;
    const balance = problem?.balance;
    if (
      typeof balance?.usedTokens === "number" &&
      typeof balance.limitTokens === "number" &&
      balance.usedTokens >= balance.limitTokens
    )
      return { code: "USER_TOKEN_QUOTA_EXHAUSTED", message: "你的本月 AI token 额度已用完，请联系管理员调整额度。" };
    const remaining = balance?.remainingTokens;
    const available =
      typeof remaining === "number" && Number.isSafeInteger(remaining) && remaining >= 0
        ? `当前可用 AI token 额度为 ${remaining.toLocaleString("zh-CN")}，`
        : "当前可用 AI token 额度";
    const message = `${available}不足以预留本次请求。`;
    return typeof balance?.reservedTokens === "number" && balance.reservedTokens > 0
      ? { code: "USER_TOKEN_QUOTA_RESERVED", message: message + "其他请求正在占用部分额度，请等它们结束后再试。" }
      : { code: problem.code, message: message + "请缩短上下文或联系管理员调整额度。" };
  }
  return quotaFailure(candidate.cause, seen);
}
