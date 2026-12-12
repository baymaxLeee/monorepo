import { z } from "zod";

import { ATTEMPT_OUTCOMES } from "../catalog.js";
import { conforming, envelopeOf, errorInfo, id, jsonValue, valueReference } from "../common.js";
import type { Envelope, ErrorInfo, JsonValue, ValueReference } from "../envelope.js";

export const EXECUTION_PLAN_VERSION = "execution-plan-v4";

export interface FrozenExecutionPlan {
  readonly version: typeof EXECUTION_PLAN_VERSION;
  readonly sessionId: string;
  readonly turnId: string;
  readonly modelRunId: string | null;
  readonly callId: string;
  readonly tool: { readonly name: string; readonly catalogRevision: string };
  readonly inputDigest: string;
  readonly action: JsonValue;
  readonly actionDigest: string;
  readonly authority: JsonValue;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
  readonly hostCapabilityDigest: string;
  readonly executionContractRevision: string;
  readonly effectClass: "read" | "write" | "destructive" | "unknown";
  readonly operationId: string;
  readonly authorizationMode: "ask-for-approval" | "risk-based-approval" | "full-access";
  readonly environment: JsonValue;
}

export const frozenExecutionPlan = conforming<FrozenExecutionPlan>()(
  z.strictObject({
    authorizationMode: z.enum(["ask-for-approval", "risk-based-approval", "full-access"]),
    action: jsonValue,
    actionDigest: z.string().min(1),
    authorityDigest: z.string().min(1),
    callId: id,
    effectClass: z.enum(["read", "write", "destructive", "unknown"]),
    environment: jsonValue,
    executionContractRevision: z.string().min(1),
    hostCapabilityDigest: z.string().min(1),
    inputDigest: z.string().min(1),
    operationId: z.string().min(1),
    modelRunId: id.nullable(),
    policyRevision: z.string().min(1),
    authority: jsonValue,
    sandboxProfile: z.string().min(1),
    tool: z.strictObject({ catalogRevision: z.string().min(1), name: z.string().min(1) }),
    sessionId: id,
    turnId: id,
    version: z.literal(EXECUTION_PLAN_VERSION),
    workspaceGeneration: z.string().min(1),
  }),
);

export interface AttemptPreparedData {
  readonly attemptId: string;
  readonly callId: string;
  readonly ordinal: number;
  readonly turnAttemptEpoch: number;
  readonly actionDigest: string;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly clearanceInteractionId?: string;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
  readonly plan: FrozenExecutionPlan;
}

export interface AttemptStartedData {
  readonly attemptId: string;
}

export type AttemptOutcome = "completed" | "failed" | "sandbox-denied" | "interrupted" | "unknown";

export interface AttemptSettledData {
  readonly attemptId: string;
  readonly outcome: AttemptOutcome;
  readonly output?: JsonValue;
  readonly outputRef?: ValueReference;
  readonly error?: ErrorInfo;
  readonly violation?: JsonValue;
  readonly requiredAuthorityDigest?: string;
}

export type AttemptPrepared = Envelope<"attempt.prepared", AttemptPreparedData>;
export type AttemptStarted = Envelope<"attempt.started", AttemptStartedData>;
export type AttemptSettled = Envelope<"attempt.settled", AttemptSettledData>;
export type AttemptFact = AttemptPrepared | AttemptStarted | AttemptSettled;

export const attemptSchemas = {
  "attempt.prepared": envelopeOf(
    "attempt.prepared",
    conforming<AttemptPreparedData>()(
      z.strictObject({
        attemptId: id,
        actionDigest: z.string().min(1),
        authorityDigest: z.string().min(1),
        callId: id,
        clearanceInteractionId: id.optional(),
        ordinal: z.number().int().positive(),
        policyRevision: z.string().min(1),
        sandboxProfile: z.string().min(1),
        turnAttemptEpoch: z.number().int().nonnegative(),
        workspaceGeneration: z.string().min(1),
        plan: frozenExecutionPlan,
      }),
    ),
  ),
  "attempt.settled": envelopeOf(
    "attempt.settled",
    conforming<AttemptSettledData>()(
      z.strictObject({
        attemptId: id,
        error: errorInfo.optional(),
        outcome: z.enum(ATTEMPT_OUTCOMES),
        output: jsonValue.optional(),
        outputRef: valueReference.optional(),
        requiredAuthorityDigest: z.string().min(1).optional(),
        violation: jsonValue.optional(),
      }),
    ),
  ),
  "attempt.started": envelopeOf("attempt.started", conforming<AttemptStartedData>()(z.strictObject({ attemptId: id }))),
};
