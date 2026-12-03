import type { FileData, ProviderOptions, ToolResultOutput } from "@ai-sdk/provider-utils";
import type { AssistantContent, FilePart, ModelMessage, TextPart, ToolContent, UserContent } from "ai";

import type {
  ImportedMessage,
  ImportedPart,
  JsonObject,
  JsonValue,
  ModelFileData,
  ModelToolOutput,
  UserPart,
  ValueReference,
} from "../protocol/session-events/index.js";
import { callTurn, conversation, modelRunTurn } from "../protocol/session-projection/selectors.js";
import type {
  CallRow,
  ContentPartRow,
  DeliveryRow,
  InteractionRow,
  ModelRunRow,
  SessionView,
} from "../protocol/session-projection/tables.js";
import { assertAnswersFollowCalls } from "../session/machine/history.js";

type AssistantPart = Exclude<AssistantContent, string>[number];

export interface RuntimeModelFile {
  readonly data: FilePart["data"];
  readonly filename?: string;
  readonly mediaType: string;
}

export interface RuntimeModelFileRequest {
  readonly filename?: string;
  readonly mediaType: string;
  readonly ref?: string;
  readonly source: "assistant" | "user";
  readonly value?: JsonValue;
  readonly valueRef?: ValueReference;
}

export interface RuntimeApprovalSignatureRequest {
  readonly approvalId: string;
  readonly input: JsonValue | undefined;
  readonly toolCallId: string;
  readonly toolName: string;
}

export interface SessionModelMessageProjectionOptions {
  readonly resolveFile?: (
    input: RuntimeModelFileRequest,
  ) => Promise<RuntimeModelFile | undefined> | RuntimeModelFile | undefined;
  readonly resolveModelOutput?: (
    input: Readonly<{ call: CallRow; reference: ValueReference }>,
  ) => Promise<ModelToolOutput | undefined> | ModelToolOutput | undefined;
  readonly signApproval?: (input: RuntimeApprovalSignatureRequest) => Promise<string | undefined> | string | undefined;
}

function ordered<T extends { readonly introducedAt: number; readonly introducedIndex: number }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort((a, b) => a.introducedAt - b.introducedAt || a.introducedIndex - b.introducedIndex);
}

function providerOptions(value: JsonObject | undefined): ProviderOptions | undefined {
  return value === undefined ? undefined : (structuredClone(value) as ProviderOptions);
}

function jsonOutput(value: JsonValue | undefined): ToolResultOutput {
  return typeof value === "string" ? { type: "text", value } : { type: "json", value: structuredClone(value ?? null) };
}

function modelFileData(value: ModelFileData): FileData {
  switch (value.type) {
    case "data":
      return { type: "data", data: value.data };
    case "url":
      return { type: "url", url: new URL(value.url) };
    case "reference":
      return { type: "reference", reference: structuredClone(value.reference) };
    case "text":
      return { type: "text", text: value.text };
  }
}

function toolOutput(value: ModelToolOutput): ToolResultOutput {
  if (value.type !== "content") {
    return {
      ...structuredClone(value),
      ...(value.providerOptions === undefined ? {} : { providerOptions: providerOptions(value.providerOptions) }),
    } as ToolResultOutput;
  }
  return {
    type: "content",
    value: value.value.map((part) => {
      const metadata =
        part.providerOptions === undefined ? {} : { providerOptions: providerOptions(part.providerOptions) };
      switch (part.type) {
        case "text":
          return { type: "text" as const, text: part.text, ...metadata };
        case "file":
          return {
            type: "file" as const,
            data: modelFileData(part.data),
            filename: part.filename,
            mediaType: part.mediaType,
            ...metadata,
          };
        case "file-data":
        case "image-data":
        case "file-url":
        case "image-url":
        case "file-id":
        case "image-file-id":
        case "file-reference":
        case "image-file-reference":
          return { ...part, providerOptions: metadata.providerOptions };
        case "custom":
          return { type: "custom" as const, ...metadata };
      }
    }),
    ...(value.providerOptions === undefined ? {} : { providerOptions: providerOptions(value.providerOptions) }),
  };
}

async function modelCallOutput(
  call: CallRow,
  options: SessionModelMessageProjectionOptions,
): Promise<ToolResultOutput> {
  // A lifecycle closure has a reason but no tool execution result to convert.
  if (
    (call.outcome === "abandoned" || call.outcome === "interrupted") &&
    call.reason !== undefined &&
    call.terminalAttemptId === undefined &&
    call.modelOutput === undefined &&
    call.modelOutputRef === undefined
  ) {
    return { type: "error-text", value: call.reason };
  }
  const frozen =
    call.modelOutput ??
    (call.modelOutputRef === undefined
      ? undefined
      : await options.resolveModelOutput?.({ call, reference: call.modelOutputRef }));
  if (frozen === undefined) {
    throw new Error(`Settled model Call ${call.callId} has no frozen model output`);
  }
  return toolOutput(frozen);
}

async function projectUserPart(
  part: UserPart,
  options: SessionModelMessageProjectionOptions,
): Promise<TextPart | FilePart | undefined> {
  if (part.kind === "text") return { type: "text", text: part.text };
  if (part.url !== undefined) {
    return {
      type: "file",
      data: new URL(part.url),
      filename: part.filename,
      mediaType: part.mediaType,
    };
  }
  if (part.unavailable === true) return undefined;
  const file = await options.resolveFile?.({
    filename: part.filename,
    mediaType: part.mediaType,
    ref: part.ref,
    source: "user",
  });
  if (file === undefined) {
    throw new Error(`No model file resolver handled user file ${part.ref ?? "without a ref"}`);
  }
  return { type: "file", ...file };
}

async function userMessage(
  parts: readonly UserPart[],
  options: SessionModelMessageProjectionOptions,
): Promise<ModelMessage | undefined> {
  const content = (await Promise.all(parts.map((part) => projectUserPart(part, options)))).filter(
    (part): part is TextPart | FilePart => part !== undefined,
  );
  return content.length === 0 ? undefined : { role: "user", content };
}

function importedToolOutput(part: Extract<ImportedPart, { readonly type: "tool" }>): ToolResultOutput {
  return part.error !== undefined ? { type: "error-text", value: part.error } : jsonOutput(part.output);
}

async function importedUserContent(
  parts: readonly ImportedPart[],
  options: SessionModelMessageProjectionOptions,
): Promise<UserContent> {
  const content: Array<TextPart | FilePart> = [];
  for (const part of parts) {
    if (part.type === "tool" || part.type === "step-start") continue;
    if (part.type === "text") {
      content.push({ type: "text", text: part.text });
      continue;
    }
    if (part.url !== undefined) {
      content.push({
        type: "file",
        data: new URL(part.url),
        filename: part.filename,
        mediaType: part.mediaType,
      });
      continue;
    }
    if (part.unavailable === true) continue;
    const file = await options.resolveFile?.({
      filename: part.filename,
      mediaType: part.mediaType,
      source: "user",
    });
    if (file === undefined) throw new Error("No model file resolver handled an imported file");
    content.push({ type: "file", ...file });
  }
  return content;
}

async function importedMessages(
  deliveryId: string,
  history: readonly ImportedMessage[],
  options: SessionModelMessageProjectionOptions,
): Promise<ModelMessage[]> {
  const result: ModelMessage[] = [];
  for (const [messageIndex, message] of history.entries()) {
    if (message.parts === undefined) {
      result.push({ role: message.role, content: message.text });
      continue;
    }
    if (message.role === "user") {
      const content = await importedUserContent(message.parts, options);
      if (typeof content === "string" || content.length > 0) result.push({ role: "user", content });
      continue;
    }
    let text: TextPart[] = [];
    let calls: Array<{
      readonly call: Extract<ImportedPart, { readonly type: "tool" }>;
      readonly toolCallId: string;
    }> = [];
    const flush = () => {
      if (calls.length === 0) return;
      result.push({
        role: "assistant",
        content: [
          ...text,
          ...calls.map(({ call, toolCallId }) => ({
            type: "tool-call" as const,
            toolCallId,
            toolName: call.name,
            input: structuredClone(call.input ?? {}),
          })),
        ],
      });
      result.push({
        role: "tool",
        content: calls.map(({ call, toolCallId }) => ({
          type: "tool-result" as const,
          toolCallId,
          toolName: call.name,
          output: importedToolOutput(call),
        })),
      });
      text = [];
      calls = [];
    };
    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type === "text") {
        flush();
        text.push({ type: "text", text: part.text });
      } else if (part.type === "tool") {
        calls.push({
          call: part,
          toolCallId: `imported:${deliveryId}:${messageIndex}:${partIndex}`,
        });
      }
    }
    flush();
    if (text.length > 0) {
      result.push({ role: "assistant", content: text.length === 1 ? text[0]!.text : text });
    }
  }
  return result;
}

function approvalForCall(view: SessionView, call: CallRow): InteractionRow | undefined {
  const approvals = ordered(
    Object.values(view.interactions).filter(
      (interaction) =>
        interaction.request.kind === "approval" &&
        "callId" in interaction.subject &&
        interaction.subject.callId === call.callId,
    ),
  );
  const approval = approvals.at(-1);
  if (approval !== undefined) {
    if (approval.approvalBinding === undefined) {
      throw new Error(`Approval ${approval.interactionId} has no exact Call binding`);
    }
    if (approval.approvalBinding.callId !== call.callId || approval.approvalBinding.inputDigest !== call.inputDigest) {
      throw new Error(`Approval ${approval.interactionId} does not bind Call ${call.callId}`);
    }
  }
  return approval;
}

async function contentPart(
  part: ContentPartRow,
  options: SessionModelMessageProjectionOptions,
): Promise<AssistantPart | undefined> {
  const metadata = providerOptions(part.providerOptions);
  if (part.kind === "text" && typeof part.value === "string") {
    return { type: "text", text: part.value, ...(metadata === undefined ? {} : { providerOptions: metadata }) };
  }
  if (part.kind === "reasoning" && typeof part.value === "string") {
    return { type: "reasoning", text: part.value, ...(metadata === undefined ? {} : { providerOptions: metadata }) };
  }
  if (part.kind === "source") return undefined;
  const custom =
    part.kind === "custom" && part.value !== null && typeof part.value === "object" && !Array.isArray(part.value)
      ? (part.value as JsonObject)
      : undefined;
  if (typeof custom?.kind === "string" && custom.kind.includes(".")) {
    return {
      type: "custom",
      kind: custom.kind as `${string}.${string}`,
      ...(metadata === undefined ? {} : { providerOptions: metadata }),
    };
  }
  if (part.kind === "reasoning-file" && typeof part.value === "string") {
    return {
      type: "reasoning-file",
      data: part.value,
      mediaType: part.mediaType ?? "application/octet-stream",
      ...(metadata === undefined ? {} : { providerOptions: metadata }),
    };
  }
  if (part.kind === "file" || part.kind === "reasoning-file") {
    if (typeof part.value === "string") {
      return {
        type: "file",
        data: part.value,
        mediaType: part.mediaType ?? "application/octet-stream",
        ...(metadata === undefined ? {} : { providerOptions: metadata }),
      };
    }
    const file = await options.resolveFile?.({
      mediaType: part.mediaType ?? part.valueRef?.mediaType ?? "application/octet-stream",
      source: "assistant",
      value: part.value,
      valueRef: part.valueRef,
    });
    if (file !== undefined) {
      if (part.kind === "reasoning-file") {
        if (
          !(
            typeof file.data === "string" ||
            file.data instanceof Uint8Array ||
            file.data instanceof ArrayBuffer ||
            file.data instanceof URL
          )
        )
          throw new Error("Reasoning file resolver must return bytes or a URL");
        return { type: "reasoning-file", data: file.data, mediaType: file.mediaType, providerOptions: metadata };
      }
      return { type: "file", ...file, providerOptions: metadata };
    }
  }
  const fallback =
    part.fallbackText ??
    (typeof part.value === "string" ? part.value : part.value === undefined ? undefined : JSON.stringify(part.value));
  return fallback === undefined
    ? undefined
    : { type: "text", text: fallback, ...(metadata === undefined ? {} : { providerOptions: metadata }) };
}

async function projectModelRun(
  view: SessionView,
  run: ModelRunRow,
  options: SessionModelMessageProjectionOptions,
): Promise<ModelMessage[]> {
  const content = Object.values(view.contentParts).filter((part) => part.modelRunId === run.modelRunId);
  const calls = Object.values(view.calls).filter(
    (call) => "modelRunId" in call.owner && call.owner.modelRunId === run.modelRunId,
  );
  const response = [
    ...content.map((row) => ({ ordinal: row.ordinal, type: "content" as const, row })),
    ...calls.map((row) => ({ ordinal: row.ordinal, type: "call" as const, row })),
  ].sort((a, b) => (a.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.ordinal ?? Number.MAX_SAFE_INTEGER));
  const assistant: AssistantContent = [];
  const tool: ToolContent = [];
  for (const part of response) {
    if (part.type === "content") {
      if (part.ordinal === undefined) {
        throw new Error(`ModelRun content ${part.row.partId} has no response ordinal`);
      }
      const projected = await contentPart(part.row, options);
      if (projected !== undefined) assistant.push(projected);
      continue;
    }
    const call = part.row;
    const callMetadata = providerOptions(call.providerOptions);
    assistant.push({
      type: "tool-call",
      toolCallId: call.callId,
      toolName: call.capability.name,
      input: structuredClone(call.inputError ? call.inputSchemaInput : (call.input ?? {})),
      ...(callMetadata === undefined ? {} : { providerOptions: callMetadata }),
      ...(call.executionOwner === "provider" ? { providerExecuted: true } : {}),
    });
    const approval = approvalForCall(view, call);
    if (call.executionOwner === "provider" && approval !== undefined) {
      const signature = await options.signApproval?.({
        approvalId: approval.interactionId,
        input: call.input,
        toolCallId: call.callId,
        toolName: call.capability.name,
      });
      assistant.push({
        type: "tool-approval-request",
        approvalId: approval.interactionId,
        toolCallId: call.callId,
        reason: approval.request.prompt,
        ...(signature === undefined ? {} : { signature }),
        ...(call.inputSchemaInput === undefined ? {} : { inputSchemaInput: structuredClone(call.inputSchemaInput) }),
      });
      if (approval.outcome === "accepted" || approval.outcome === "declined") {
        tool.push({
          type: "tool-approval-response",
          approvalId: approval.interactionId,
          approved: approval.outcome === "accepted",
          reason: approval.reason,
          providerExecuted: true,
        });
      }
    }
    if (call.status !== "settled") continue;
    const result = {
      type: "tool-result" as const,
      toolCallId: call.callId,
      toolName: call.capability.name,
      output: await modelCallOutput(call, options),
      ...(call.resultProviderOptions === undefined
        ? {}
        : { providerOptions: providerOptions(call.resultProviderOptions) }),
    };
    if (call.executionOwner === "provider") assistant.push(result);
    else tool.push(result);
  }
  const messages: ModelMessage[] = [];
  if (assistant.length > 0) messages.push({ role: "assistant", content: assistant });
  if (tool.length > 0) messages.push({ role: "tool", content: tool });
  return messages;
}

async function projectDelivery(
  delivery: DeliveryRow,
  options: SessionModelMessageProjectionOptions,
): Promise<ModelMessage[]> {
  const message = await userMessage(delivery.parts ?? [], options);
  return [
    ...(delivery.history === undefined ? [] : await importedMessages(delivery.deliveryId, delivery.history, options)),
    ...(message === undefined ? [] : [message]),
  ];
}

/** Rebuild the active AI SDK history from committed Session facts. */
export async function projectSessionModelMessages(
  view: SessionView,
  options: SessionModelMessageProjectionOptions = {},
): Promise<readonly ModelMessage[]> {
  const messages: ModelMessage[] = [];
  for (const turn of conversation(view)) {
    const deliveries = ordered(Object.values(view.deliveries).filter((delivery) => delivery.turnId === turn.turnId));
    const modelRuns = Object.values(view.modelRuns)
      .filter((run) => modelRunTurn(view, run.modelRunId) === turn.turnId)
      .sort(
        (a, b) =>
          (a.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.ordinal ?? Number.MAX_SAFE_INTEGER) ||
          a.introducedAt - b.introducedAt ||
          a.introducedIndex - b.introducedIndex,
      );
    const timeline = [
      ...deliveries.map((row) => ({
        at: row.consumedAt ?? row.introducedAt,
        index: row.consumedIndex ?? row.introducedIndex,
        kind: "delivery" as const,
        row,
      })),
      ...modelRuns.map((row) => ({
        at: row.introducedAt,
        index: row.introducedIndex,
        kind: "model" as const,
        row,
      })),
    ].sort((a, b) => a.at - b.at || a.index - b.index || a.kind.localeCompare(b.kind));
    for (const entry of timeline) {
      messages.push(
        ...(entry.kind === "delivery"
          ? await projectDelivery(entry.row, options)
          : await projectModelRun(view, entry.row, options)),
      );
    }
    const direct = ordered(Object.values(view.contentParts).filter((part) => part.turnId === turn.turnId));
    const directContent = (await Promise.all(direct.map((part) => contentPart(part, options)))).filter(
      (part): part is NonNullable<typeof part> => part !== undefined,
    );
    if (directContent.length > 0) messages.push({ role: "assistant", content: directContent });
  }
  assertAnswersFollowCalls(messages);
  return Object.freeze(messages);
}

/** Fail closed before a model call while Runtime-owned work is unresolved. */
export function assertSessionReadyForModel(view: SessionView, turnId: string): void {
  for (const call of Object.values(view.calls)) {
    if (callTurn(view, call) !== turnId) continue;
    if (call.executionOwner !== "provider" && call.status !== "settled") {
      throw new Error(`Runtime Call ${call.callId} must settle before the next ModelRun`);
    }
    const approval = approvalForCall(view, call);
    if (approval?.status === "open") {
      throw new Error(`Call ${call.callId} is waiting for Interaction ${approval.interactionId}`);
    }
  }
}

export function assertSessionCallOwnership(view: SessionView): void {
  for (const call of Object.values(view.calls)) {
    if ("modelRunId" in call.owner && callTurn(view, call) === undefined) {
      throw new Error(`Call ${call.callId} has no owning Turn`);
    }
  }
}
