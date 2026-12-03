import { defined, fact } from "#harness/facts.js";
// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { canonicalDigest } from "#protocol/canonical.js";
import type { Cause, ErrorInfo, JsonObject, JsonValue } from "#protocol/session-events/envelope.js";
import type { FactOf, Progress } from "#protocol/session-events/facts.js";
import type {
  CallOwner,
  Capability,
  ClearedBy,
  ExecutionOwner,
  ModelToolOutput,
} from "#protocol/session-events/families/call.js";

export function callRequested(input: {
  readonly callId: string;
  readonly owner: CallOwner;
  readonly capability: Capability;
  readonly input: unknown;
  readonly catalogRevision: string;
  readonly executionOwner: ExecutionOwner;
  readonly ordinal: number;
  readonly inputSchemaInput?: unknown;
  readonly providerOptions?: unknown;
  readonly inputError?: ErrorInfo;
}): FactOf<"call.requested"> {
  return fact("call.requested", {
    callId: input.callId,
    capability: input.capability,
    catalogRevision: input.catalogRevision,
    executionOwner: input.executionOwner,
    input: input.inputError === undefined ? toJsonValue(input.input) : undefined,
    inputSchemaInput: input.inputSchemaInput === undefined ? undefined : toJsonValue(input.inputSchemaInput),
    inputDigest: canonicalDigest(input.input),
    inputError: input.inputError,
    ordinal: input.ordinal,
    owner: input.owner,
    providerOptions: toJsonObject(input.providerOptions),
  });
}

export function callStarted(
  callId: string,
  options: { readonly clearedBy?: ClearedBy; readonly taskId?: string } = {},
): FactOf<"call.started"> {
  return fact("call.started", {
    callId,
    clearedBy: options.clearedBy,
    taskId: options.taskId,
  });
}

export function callSettled(input: {
  readonly callId: string;
  readonly outcome: FactOf<"call.settled">["data"]["outcome"];
  readonly output?: unknown;
  readonly error?: ErrorInfo;
  readonly outputOf?: { readonly callId: string };
  readonly reason?: string;
  readonly cause?: Cause;
  readonly label?: string;
  readonly terminalAttemptId?: string;
  readonly modelOutput?: ModelToolOutput;
  readonly modelOutputRef?: FactOf<"call.settled">["data"]["modelOutputRef"];
  readonly resultProviderOptions?: unknown;
}): FactOf<"call.settled"> {
  return fact("call.settled", {
    callId: input.callId,
    cause: input.cause,
    error: input.error,
    label: input.label,
    modelOutput: input.modelOutput,
    modelOutputRef: input.modelOutputRef,
    outcome: input.outcome,
    output: input.output === undefined ? undefined : toJsonValue(input.output),
    outputOf: input.outputOf,
    reason: input.reason,
    resultProviderOptions: toJsonObject(input.resultProviderOptions),
    terminalAttemptId: input.terminalAttemptId,
  });
}

export function callProgress(callId: string, output: unknown, label?: string): Progress {
  return {
    data: defined({ callId, output: toJsonValue(output), label }),
    type: "call.progress",
  } as Progress;
}

export function toJsonValue(value: unknown): JsonValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    return String(value);
  }
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

export function toJsonObject(value: unknown): JsonObject | undefined {
  if (value === undefined) return undefined;
  const normalized = toJsonValue(value);
  if (normalized === null || typeof normalized !== "object" || Array.isArray(normalized)) {
    throw new TypeError("Expected provider options to be a JSON object");
  }
  return normalized as JsonObject;
}
