import { z } from "zod";

import { CALL_OUTCOMES } from "../catalog.js";
import { cause, conforming, envelopeOf, errorInfo, id, jsonValue, jsonObject, valueReference } from "../common.js";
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
 * asked for.
 */
export type CallOwner = { readonly modelRunId: string } | { readonly callId: string } | { readonly turnId: string };

/**
 * What a call can invoke: a tool, an agent, a skill to load, or `control`, the model managing its
 * own tasks (waiting on or cancelling them), which readers showing activity usually leave out.
 */
const capabilityKinds = ["tool", "agent", "skill", "control"] as const;
export type CapabilityKind = (typeof capabilityKinds)[number];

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

/** The payload of `call.requested`: a call is introduced, with what asked for it, what it invokes, and its input. */
export interface CallRequestedData {
  readonly callId: string;
  readonly owner: CallOwner;
  /** The first child binds this batch to its private recovery cursor. */
  readonly program?: { readonly interruptionId: string; readonly cursorDigest?: string };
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
  /** Position of the SDK tool-result, which can arrive in a later response. */
  readonly providerResult?: { readonly modelRunId: string; readonly ordinal: number };
  /** The call whose `call.settled` carries this call's output, for calls a reply settled together. */
  readonly error?: ErrorInfo;
  /** Open: `turn-cancelled` and `authorization-required` for interrupted calls, among others. */
  readonly reason?: string;
  /** Who rejected the call: `{interactionId}` or `{policy}`. */
  readonly cause?: Cause;
  /** The call's label once it settled, from the tool. */
  readonly label?: string;
}

/** The fact that introduces a call. */
export type CallRequested = Envelope<"call.requested", CallRequestedData>;
/** The fact recording that a call started running. */
export type CallStarted = Envelope<"call.started", CallStartedData>;
/** The terminal fact of a call. */
export type CallSettled = Envelope<"call.settled", CallSettledData>;
/** Any fact in the `call` family. */
export type CallFact = CallRequested | CallStarted | CallSettled;

const owner = conforming<CallOwner>()(
  z.union([z.strictObject({ modelRunId: id }), z.strictObject({ callId: id }), z.strictObject({ turnId: id })]),
);

const providerOptions = jsonObject;
const modelFileData = z.union([
  z.strictObject({ data: z.string(), type: z.literal("data") }),
  z.strictObject({ type: z.literal("url"), url: z.string() }),
  z.strictObject({ reference: z.record(z.string(), z.string()), type: z.literal("reference") }),
  z.strictObject({ text: z.string(), type: z.literal("text") }),
]);
const contentProviderOptions = providerOptions.optional();
const modelToolContentPart = z.discriminatedUnion("type", [
  z.strictObject({ providerOptions: contentProviderOptions, text: z.string(), type: z.literal("text") }),
  z.strictObject({
    data: modelFileData,
    filename: z.string().optional(),
    mediaType: z.string(),
    providerOptions: contentProviderOptions,
    type: z.literal("file"),
  }),
  z.strictObject({
    data: z.string(),
    filename: z.string().optional(),
    mediaType: z.string(),
    providerOptions: contentProviderOptions,
    type: z.literal("file-data"),
  }),
  z.strictObject({
    data: z.string(),
    filename: z.string().optional(),
    mediaType: z.string(),
    providerOptions: contentProviderOptions,
    type: z.literal("image-data"),
  }),
  z.strictObject({
    mediaType: z.string().optional(),
    providerOptions: contentProviderOptions,
    type: z.literal("file-url"),
    url: z.string(),
  }),
  z.strictObject({ providerOptions: contentProviderOptions, type: z.literal("image-url"), url: z.string() }),
  z.strictObject({
    fileId: z.union([z.string(), z.record(z.string(), z.string())]),
    providerOptions: contentProviderOptions,
    type: z.literal("file-id"),
  }),
  z.strictObject({
    fileId: z.union([z.string(), z.record(z.string(), z.string())]),
    providerOptions: contentProviderOptions,
    type: z.literal("image-file-id"),
  }),
  z.strictObject({
    providerOptions: contentProviderOptions,
    providerReference: z.record(z.string(), z.string()),
    type: z.literal("file-reference"),
  }),
  z.strictObject({
    providerOptions: contentProviderOptions,
    providerReference: z.record(z.string(), z.string()),
    type: z.literal("image-file-reference"),
  }),
  z.strictObject({ providerOptions: contentProviderOptions, type: z.literal("custom") }),
]);
export const modelToolOutput = conforming<ModelToolOutput>()(
  z.union([
    z.strictObject({ providerOptions: providerOptions.optional(), type: z.literal("text"), value: z.string() }),
    z.strictObject({ providerOptions: providerOptions.optional(), type: z.literal("json"), value: jsonValue }),
    z.strictObject({
      providerOptions: providerOptions.optional(),
      reason: z.string().optional(),
      type: z.literal("execution-denied"),
    }),
    z.strictObject({ providerOptions: providerOptions.optional(), type: z.literal("error-text"), value: z.string() }),
    z.strictObject({ providerOptions: providerOptions.optional(), type: z.literal("error-json"), value: jsonValue }),
    z.strictObject({
      providerOptions: providerOptions.optional(),
      type: z.literal("content"),
      value: z.array(modelToolContentPart),
    }),
  ]),
);

export const clearedBySchema = conforming<ClearedBy>()(
  z.union([z.strictObject({ policy: z.string() }), z.strictObject({ interactionId: id })]),
);

export const callSchemas = {
  "call.requested": envelopeOf(
    "call.requested",
    conforming<CallRequestedData>()(
      z.strictObject({
        callId: id,
        capability: z.strictObject({
          kind: z.enum(capabilityKinds),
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
        executionOwner: z.enum(["runtime", "client", "provider"]),
        ordinal: z.number().int().nonnegative(),
        providerOptions: providerOptions.optional(),
        owner,
        program: z.strictObject({ interruptionId: id, cursorDigest: z.string().length(64).optional() }).optional(),
      }),
    ),
  ),
  "call.settled": envelopeOf(
    "call.settled",
    conforming<CallSettledData>()(
      z.strictObject({
        callId: id,
        terminalAttemptId: id.optional(),
        cause: cause.optional(),
        error: errorInfo.optional(),
        outcome: z.enum(CALL_OUTCOMES),
        modelOutput: modelToolOutput.optional(),
        modelOutputRef: valueReference.optional(),
        output: jsonValue.optional(),
        outputRef: valueReference.optional(),
        reason: z.string().optional(),
        resultProviderOptions: providerOptions.optional(),
        providerResult: z.strictObject({ modelRunId: id, ordinal: z.number().int().nonnegative() }).optional(),
        label: z.string().optional(),
      }),
    ),
  ),
  "call.started": envelopeOf(
    "call.started",
    conforming<CallStartedData>()(
      z.strictObject({ callId: id, clearedBy: clearedBySchema.optional(), taskId: id.optional() }),
    ),
  ),
};
