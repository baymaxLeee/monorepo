import { tokenUsage, type LanguageModelUsage } from "ai";

import type { ErrorInfo, Usage } from "#protocol/session-events/envelope.js";
import type { Fact, FactOf } from "#protocol/session-events/facts.js";
import type { ModelOwner } from "#protocol/session-events/families/model.js";

export function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

export function fact<T extends Fact["type"]>(type: T, data: FactOf<T>["data"], scope?: FactOf<T>["scope"]): FactOf<T> {
  const envelope = { data: defined(data as object), type } as FactOf<T>;
  return scope === undefined ? envelope : ({ ...envelope, scope } as FactOf<T>);
}

/** Record one SDK response. Only usage.recorded contributes to session totals. */
export function usageOf(usage: LanguageModelUsage): Usage {
  const counts = tokenUsage().record(usage);
  return defined({
    cacheReadTokens: counts.cachedInputTokens ?? 0,
    cacheWriteTokens: counts.cacheWriteTokens ?? 0,
    reasoningTokens: counts.reasoningTokens,
    inputTokens: counts.inputTokens,
    outputTokens: counts.outputTokens,
  });
}

export function errorInfo(error: unknown, code = "RUNTIME_ERROR"): ErrorInfo {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return {
      code: error.code,
      message: error.message,
      ...("name" in error && typeof error.name === "string" && { name: error.name }),
    };
  }
  if (error instanceof Error) return { code, message: error.message, name: error.name };
  return { code, message: typeof error === "string" ? error : (JSON.stringify(error) ?? String(error)) };
}

export function modelRunRequested(
  owner: ModelOwner,
  modelRunId: string,
  settingsRevision: number,
): FactOf<"model.requested"> {
  return fact("model.requested", { owner, modelRunId, settingsRevision });
}

export function modelRunStarted(input: FactOf<"model.started">["data"]): FactOf<"model.started"> {
  return fact("model.started", input);
}

export function modelRunUsageRecorded(modelRunId: string, usage: Usage): FactOf<"usage.recorded"> {
  return fact("usage.recorded", { kind: "model", owner: { modelRunId }, usage });
}

export function modelRunSettledFacts(input: FactOf<"model.settled">["data"] & { readonly usage?: Usage }): Fact[] {
  const { usage, ...settled } = input;
  return [
    fact("model.settled", settled),
    ...(usage === undefined ? [] : [modelRunUsageRecorded(input.modelRunId, usage)]),
  ];
}
