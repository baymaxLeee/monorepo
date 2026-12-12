import type { ToolResultPart } from "ai";

import type { ErrorInfo, Fact, InteractionRequest } from "#protocol/session-events/index.js";
import { callTurn } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { freezeToolResultOutput } from "../../execution/ai-sdk-values.js";
import { callRequested, callSettled, toJsonObject, unknownEffectOutput } from "../call-facts.js";
import type { Commit } from "../types.js";
import { commitOf, fact } from "./commit.js";

export interface RuntimeRecordedCall {
  readonly callId: string;
  readonly name: string;
  readonly input: unknown;
  readonly ordinal: number;
  readonly kind?: "tool" | "agent" | "skill" | "control";
  readonly label?: string;
  readonly toolMetadata?: unknown;
  readonly executionOwner?: "runtime" | "client" | "provider";
  readonly inputSchemaInput?: unknown;
  readonly providerOptions?: unknown;
  readonly inputError?: ErrorInfo;
}

export interface RuntimeInteractionRequest {
  readonly interactionId: string;
  readonly call: RuntimeRecordedCall;
  readonly subjectRevision: number;
  readonly request: InteractionRequest;
}

export interface ModelCall {
  readonly type: "call";
  readonly call: RuntimeRecordedCall;
  readonly interaction?: RuntimeInteractionRequest;
  readonly supportsDeferredResults?: boolean;
}

export interface ProviderResult {
  readonly type: "tool-result";
  readonly result: ToolResultPart;
  readonly ordinal: number;
  readonly output?: unknown;
  readonly error?: ErrorInfo;
}

export function requestCall(modelRunId: string, catalogRevision: string, part: ModelCall): Commit {
  const { call, interaction } = part;
  const events: Fact[] = [
    callRequested({
      callId: call.callId,
      capability: {
        kind: call.kind ?? "tool",
        name: call.name,
        label: call.label,
        metadata: toJsonObject(call.toolMetadata),
      },
      catalogRevision,
      executionOwner: call.executionOwner ?? "runtime",
      input: call.input,
      inputSchemaInput: call.inputError ? call.input : call.inputSchemaInput,
      inputError: call.inputError,
      ordinal: call.ordinal,
      owner: { modelRunId },
      providerOptions: call.providerOptions,
    }),
  ];
  if (call.inputError && call.executionOwner !== "provider") {
    events.push(
      callSettled({
        callId: call.callId,
        outcome: "failed",
        error: call.inputError,
        modelOutput: { type: "error-text", value: call.inputError.message },
      }),
    );
  } else if (interaction) {
    if (
      interaction.call.callId !== call.callId ||
      interaction.request.kind !== "question" ||
      call.executionOwner !== "client" ||
      call.name !== "ask_user"
    )
      throw new Error("Only an ask_user request can open a question while recording the model response");
    events.push(
      fact("interaction.opened", {
        interactionId: interaction.interactionId,
        request: interaction.request,
        subject: { callId: call.callId },
        subjectRevision: interaction.subjectRevision,
      }),
    );
  }
  return commitOf(events);
}

/** A deferred SDK result is attached to its original call but retains its own
 * response position. No provider tool can be routed through the local executor. */
export function settleProviderCall(
  view: SessionView,
  turnId: string,
  modelRunId: string,
  part: ProviderResult,
  issued: ReadonlyMap<string, ModelCall>,
): Commit {
  const { result, error, output, ordinal } = part;
  const { toolCallId: callId, toolName } = result;
  const current = issued.get(callId)?.call;
  const previous = view.calls[callId];
  if (
    current
      ? current.executionOwner !== "provider" || current.name !== toolName || current.ordinal >= ordinal
      : previous?.executionOwner !== "provider" ||
        previous.status !== "requested" ||
        previous.capability.name !== toolName ||
        callTurn(view, previous) !== turnId
  ) {
    throw new Error("Provider result does not match a pending provider call: " + callId);
  }
  return commitOf([
    callSettled({
      callId,
      output,
      error,
      outcome: error === undefined ? "completed" : "failed",
      modelOutput: freezeToolResultOutput(result.output),
      resultProviderOptions: result.providerOptions,
      providerResult: { modelRunId, ordinal },
    }),
  ]);
}

export function missingProviderResult(callId: string) {
  const message = "The provider returned no result for this tool.";
  return callSettled({
    callId,
    outcome: "interrupted",
    error: { code: "PROVIDER_RESULT_MISSING", message },
    modelOutput: unknownEffectOutput(message),
  });
}
