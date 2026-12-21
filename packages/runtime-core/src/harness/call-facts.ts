import { canonicalDigest } from "#protocol/canonical.js";
import type { Cause, ErrorInfo, JsonObject, JsonValue } from "#protocol/session-events/envelope.js";
import type { FactOf } from "#protocol/session-events/facts.js";
import type {
  CallOwner,
  Capability,
  ClearedBy,
  ExecutionOwner,
  ModelToolOutput,
} from "#protocol/session-events/families/call.js";
import { parseJsonValue } from "#shared/json.js";

import { fact } from "./facts.js";

export function unknownEffectOutput(message: string): ModelToolOutput {
  return {
    type: "error-text",
    value: `${message} This operation may already have taken effect. Before repeating it, check whether it already happened.`,
  };
}

export function callRequested(input: {
  readonly callId: string;
  readonly owner: CallOwner;
  /** The first child binds this batch to its private recovery cursor. */
  readonly program?: { readonly interruptionId: string; readonly cursorDigest?: string };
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
    program: input.program,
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
  readonly reason?: string;
  readonly cause?: Cause;
  readonly label?: string;
  readonly terminalAttemptId?: string;
  readonly modelOutput?: ModelToolOutput;
  readonly modelOutputRef?: FactOf<"call.settled">["data"]["modelOutputRef"];
  readonly resultProviderOptions?: unknown;
  readonly providerResult?: FactOf<"call.settled">["data"]["providerResult"];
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
    reason: input.reason,
    resultProviderOptions: toJsonObject(input.resultProviderOptions),
    providerResult: input.providerResult,
    terminalAttemptId: input.terminalAttemptId,
  });
}

export function toJsonValue(value: unknown): JsonValue {
  return parseJsonValue(value === undefined ? null : value);
}

export function toJsonObject(value: unknown): JsonObject | undefined {
  if (value === undefined) return undefined;
  const normalized = toJsonValue(value);
  if (normalized === null || typeof normalized !== "object" || Array.isArray(normalized)) {
    throw new TypeError("Expected provider options to be a JSON object");
  }
  return normalized as JsonObject;
}
