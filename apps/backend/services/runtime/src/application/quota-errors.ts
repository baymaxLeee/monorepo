type ErrorShape = {
  cause?: unknown;
  code?: unknown;
  data?: unknown;
  message?: unknown;
  responseBody?: unknown;
};

type QuotaProblem = {
  code?: unknown;
  balance?: { usedTokens?: unknown; limitTokens?: unknown } | null;
};

const QUOTA_MESSAGES = {
  USER_TOKEN_QUOTA_EXCEEDED: "当前可用 AI token 额度不足以预留本次请求。",
  USER_TOKEN_QUOTA_UNAVAILABLE: "暂时无法获取 AI token 额度，请稍后重试。",
} as const;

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

export function quotaFailureMessage(error: unknown, seen = new Set<unknown>()): string | null {
  if (!error || seen.has(error)) return null;
  seen.add(error);
  const candidate = (typeof error === "object" ? error : { message: error }) as ErrorShape;
  const problems = [problemFrom(candidate.data), problemFromBody(candidate.responseBody), problemFrom(candidate)];
  for (const problem of problems) {
    const code = typeof problem?.code === "string" ? problem.code : "";
    const balance = problem?.balance;
    if (
      code === "USER_TOKEN_QUOTA_EXCEEDED" &&
      typeof balance?.usedTokens === "number" &&
      typeof balance.limitTokens === "number" &&
      balance.usedTokens >= balance.limitTokens
    )
      return "你的本月 AI token 额度已用完，请联系管理员调整额度。";
    if (Object.hasOwn(QUOTA_MESSAGES, code)) return QUOTA_MESSAGES[code as keyof typeof QUOTA_MESSAGES];
  }
  return quotaFailureMessage(candidate.cause, seen);
}

export function isUserTokenQuotaProblem(value: unknown): boolean {
  const code = problemFrom(value)?.code;
  return typeof code === "string" && Object.hasOwn(QUOTA_MESSAGES, code);
}
