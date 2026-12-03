// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { z } from "zod";

import {
  cause,
  conforming,
  envelopeOf,
  errorInfo,
  id,
  jsonValue,
  jsonObject,
  known,
  valueReference,
} from "../common.js";
import type { Cause, Envelope, ErrorInfo, JsonObject, JsonValue, ValueReference } from "../envelope.js";

export type ModelFileData =
  | { readonly type: "data"; readonly data: string }
  | { readonly type: "url"; readonly url: string }
  | { readonly type: "reference"; readonly reference: Readonly<Record<string, string>> }
  | { readonly type: "text"; readonly text: string };

export type ModelToolContentPart =
  | { readonly type: "text"; readonly text: string; readonly providerOptions?: JsonObject }
  | {
      readonly type: "file";
      readonly data: ModelFileData;
      readonly mediaType: string;
      readonly filename?: string;
      readonly providerOptions?: JsonObject;
    }
  | {
      readonly type: "file-data" | "image-data";
      readonly data: string;
      readonly mediaType: string;
      readonly filename?: string;
      readonly providerOptions?: JsonObject;
    }
  | {
      readonly type: "file-url";
      readonly url: string;
      readonly mediaType?: string;
      readonly providerOptions?: JsonObject;
    }
  | { readonly type: "image-url"; readonly url: string; readonly providerOptions?: JsonObject }
  | {
      readonly type: "file-id" | "image-file-id";
      readonly fileId: string | Readonly<Record<string, string>>;
      readonly providerOptions?: JsonObject;
    }
  | {
      readonly type: "file-reference" | "image-file-reference";
      readonly providerReference: Readonly<Record<string, string>>;
      readonly providerOptions?: JsonObject;
    }
  | { readonly type: "custom"; readonly providerOptions?: JsonObject };

export type ModelToolOutput =
  | { readonly type: "text"; readonly value: string; readonly providerOptions?: JsonObject }
  | { readonly type: "json"; readonly value: JsonValue; readonly providerOptions?: JsonObject }
  | { readonly type: "execution-denied"; readonly reason?: string; readonly providerOptions?: JsonObject }
  | { readonly type: "error-text"; readonly value: string; readonly providerOptions?: JsonObject }
  | { readonly type: "error-json"; readonly value: JsonValue; readonly providerOptions?: JsonObject }
  | {
      readonly type: "content";
      readonly value: readonly ModelToolContentPart[];
      readonly providerOptions?: JsonObject;
    };

/**
 * What made a call: a model run, the call it runs inside, or its turn, for a call no model run
 * asked for. A newer eve can add one.
 */
export type CallOwner = { readonly modelRunId: string } | { readonly callId: string } | { readonly turnId: string };

/**
 * What a call can invoke: a tool, an agent, a skill to load, or `control`, the model managing its
 * own tasks (waiting on or cancelling them), which readers showing activity usually leave out. A
 * newer eve can add one: a reader's switch keeps a default branch.
 */
export type CapabilityKind = "tool" | "agent" | "skill" | "control";

/** What a call invokes. */
export interface Capability {
  readonly kind: CapabilityKind;
  readonly name: string;
  readonly label?: string;
  /** Frozen AI SDK tool metadata used by every host's UI projection. */
  readonly metadata?: JsonObject;
  /** An `agent` another deployment serves: a remote agent, not a subagent of this one. */
  readonly remote?: true;
  /**
   * Its tool set `label: false`: readers showing activity leave the call out, as they do `control`
   * calls.
   */
  readonly hidden?: true;
}

/**
 * The semantic executor of a Call. Cloud and Desktop are host adapters for the same Runtime
 * owner; they are deliberately not separate protocol values.
 */
export type ExecutionOwner = "runtime" | "client" | "provider";

/** A preview of a call's input as the model writes it. The first record announces the call. */
export interface CallInputData {
  readonly callId: string;
  /** On the announcing record only: the entry the model calls, and what it invokes. */
  readonly name?: string;
  readonly kind?: CapabilityKind;
  readonly delta: string;
}

/** The payload of `call.requested`: a call is introduced, with what asked for it, what it invokes, and its input. */
export interface CallRequestedData {
  readonly callId: string;
  readonly owner: CallOwner;
  readonly capability: Capability;
  readonly input?: JsonValue;
  readonly inputRef?: ValueReference;
  /** Raw schema input when validation/refinement changed the model-provided input. */
  readonly inputSchemaInput?: JsonValue;
  readonly inputDigest: string;
  readonly catalogRevision: string;
  readonly executionOwner: ExecutionOwner;
  readonly ordinal: number;
  /** Frozen serializable provider metadata for the model-facing tool-call part. */
  readonly providerOptions?: JsonObject;
  /** The model's input didn't validate; the call settles `failed` and never runs. */
  readonly inputError?: ErrorInfo;
}

/** What cleared a call to run. Absent when it needed no approval. */
export type ClearedBy = { readonly policy: string } | { readonly interactionId: string };

/** The payload of `call.started`: a call cleared to run begins. */
export interface CallStartedData {
  readonly callId: string;
  readonly clearedBy?: ClearedBy;
  /** The task that serves the call. */
  readonly taskId?: string;
}

/** A bounded snapshot of a call's output so far; the latest replaces earlier ones. */
export interface CallProgressData {
  readonly callId: string;
  readonly output: JsonValue;
  /** The call's label for this output, from the tool. */
  readonly label?: string;
}

/** How a call ended, as recorded on `call.settled`. */
export type CallOutcome = "completed" | "failed" | "rejected" | "interrupted" | "abandoned";

/** The payload of `call.settled`: a call ends, with its outcome and output or error. */
export interface CallSettledData {
  readonly callId: string;
  readonly terminalAttemptId?: string;
  readonly outcome: CallOutcome;
  readonly output?: JsonValue;
  readonly outputRef?: ValueReference;
  /** Frozen model-facing output after the tool's toModelOutput conversion. */
  readonly modelOutput?: ModelToolOutput;
  readonly modelOutputRef?: ValueReference;
  /** Frozen provider metadata for the model-facing tool-result part. */
  readonly resultProviderOptions?: JsonObject;
  /** The call whose `call.settled` carries this call's output, for calls a reply settled together. */
  readonly outputOf?: { readonly callId: string };
  readonly error?: ErrorInfo;
  /** Open: `turn-cancelled` and `authorization-required` for interrupted calls, among others. */
  readonly reason?: string;
  /** Who rejected the call: `{interactionId}` or `{policy}`. */
  readonly cause?: Cause;
  /** The call's label once it settled, from the tool. */
  readonly label?: string;
}

/** A progress record previewing a call's input as the model writes it. */
export type CallInput = Envelope<"call.input", CallInputData>;
/** The fact that introduces a call. */
export type CallRequested = Envelope<"call.requested", CallRequestedData>;
/** The fact recording that a call started running. */
export type CallStarted = Envelope<"call.started", CallStartedData>;
/** A progress record with a snapshot of a call's output so far. */
export type CallProgress = Envelope<"call.progress", CallProgressData>;
/** The terminal fact of a call. */
export type CallSettled = Envelope<"call.settled", CallSettledData>;
/** Any fact in the `call` family. */
export type CallFact = CallRequested | CallStarted | CallSettled;
/** Any progress record in the `call` family. */
export type CallProgressRecord = CallInput | CallProgress;

const owner = conforming<CallOwner>()(
  z.union([z.object({ modelRunId: id }), z.object({ callId: id }), z.object({ turnId: id })]),
);

const providerOptions = jsonObject;
const modelFileData = z.union([
  z.object({ data: z.string(), type: z.literal("data") }),
  z.object({ type: z.literal("url"), url: z.string() }),
  z.object({ reference: z.record(z.string(), z.string()), type: z.literal("reference") }),
  z.object({ text: z.string(), type: z.literal("text") }),
]);
const contentProviderOptions = providerOptions.optional();
const modelToolContentPart = z.discriminatedUnion("type", [
  z.object({ providerOptions: contentProviderOptions, text: z.string(), type: z.literal("text") }),
  z.object({
    data: modelFileData,
    filename: z.string().optional(),
    mediaType: z.string(),
    providerOptions: contentProviderOptions,
    type: z.literal("file"),
  }),
  z.object({
    data: z.string(),
    filename: z.string().optional(),
    mediaType: z.string(),
    providerOptions: contentProviderOptions,
    type: z.literal("file-data"),
  }),
  z.object({
    data: z.string(),
    filename: z.string().optional(),
    mediaType: z.string(),
    providerOptions: contentProviderOptions,
    type: z.literal("image-data"),
  }),
  z.object({
    mediaType: z.string().optional(),
    providerOptions: contentProviderOptions,
    type: z.literal("file-url"),
    url: z.string(),
  }),
  z.object({ providerOptions: contentProviderOptions, type: z.literal("image-url"), url: z.string() }),
  z.object({
    fileId: z.union([z.string(), z.record(z.string(), z.string())]),
    providerOptions: contentProviderOptions,
    type: z.literal("file-id"),
  }),
  z.object({
    fileId: z.union([z.string(), z.record(z.string(), z.string())]),
    providerOptions: contentProviderOptions,
    type: z.literal("image-file-id"),
  }),
  z.object({
    providerOptions: contentProviderOptions,
    providerReference: z.record(z.string(), z.string()),
    type: z.literal("file-reference"),
  }),
  z.object({
    providerOptions: contentProviderOptions,
    providerReference: z.record(z.string(), z.string()),
    type: z.literal("image-file-reference"),
  }),
  z.object({ providerOptions: contentProviderOptions, type: z.literal("custom") }),
]);
const modelToolOutput = conforming<ModelToolOutput>()(
  z.union([
    z.object({ providerOptions: providerOptions.optional(), type: z.literal("text"), value: z.string() }),
    z.object({ providerOptions: providerOptions.optional(), type: z.literal("json"), value: jsonValue }),
    z.object({
      providerOptions: providerOptions.optional(),
      reason: z.string().optional(),
      type: z.literal("execution-denied"),
    }),
    z.object({ providerOptions: providerOptions.optional(), type: z.literal("error-text"), value: z.string() }),
    z.object({ providerOptions: providerOptions.optional(), type: z.literal("error-json"), value: jsonValue }),
    z.object({
      providerOptions: providerOptions.optional(),
      type: z.literal("content"),
      value: z.array(modelToolContentPart),
    }),
  ]),
);

export const clearedBySchema = conforming<ClearedBy>()(
  z.union([z.object({ policy: z.string() }), z.object({ interactionId: id })]),
);

export const callSchemas = {
  "call.requested": envelopeOf(
    "call.requested",
    conforming<CallRequestedData>()(
      z.object({
        callId: id,
        capability: z.object({
          kind: known<CapabilityKind>(),
          name: z.string(),
          metadata: jsonObject.optional(),
          remote: z.literal(true).optional(),
          label: z.string().optional(),
          hidden: z.literal(true).optional(),
        }),
        input: jsonValue.optional(),
        inputSchemaInput: jsonValue.optional(),
        inputDigest: z.string().min(1),
        inputError: errorInfo.optional(),
        inputRef: valueReference.optional(),
        catalogRevision: z.string().min(1),
        executionOwner: known<ExecutionOwner>(),
        ordinal: z.number().int().nonnegative(),
        providerOptions: providerOptions.optional(),
        owner,
      }),
    ),
  ),
  "call.settled": envelopeOf(
    "call.settled",
    conforming<CallSettledData>()(
      z.object({
        callId: id,
        terminalAttemptId: id.optional(),
        cause: cause.optional(),
        error: errorInfo.optional(),
        outcome: known<CallOutcome>(),
        modelOutput: modelToolOutput.optional(),
        modelOutputRef: valueReference.optional(),
        output: jsonValue.optional(),
        outputOf: z.object({ callId: id }).optional(),
        outputRef: valueReference.optional(),
        reason: z.string().optional(),
        resultProviderOptions: providerOptions.optional(),
        label: z.string().optional(),
      }),
    ),
  ),
  "call.started": envelopeOf(
    "call.started",
    conforming<CallStartedData>()(
      z.object({ callId: id, clearedBy: clearedBySchema.optional(), taskId: id.optional() }),
    ),
  ),
};

export const callProgressSchemas = {
  "call.input": envelopeOf(
    "call.input",
    conforming<CallInputData>()(
      z.object({
        callId: id,
        delta: z.string(),
        kind: known<CapabilityKind>().optional(),
        name: z.string().optional(),
      }),
    ),
  ),
  "call.progress": envelopeOf(
    "call.progress",
    conforming<CallProgressData>()(z.object({ callId: id, output: jsonValue, label: z.string().optional() })),
  ),
};
