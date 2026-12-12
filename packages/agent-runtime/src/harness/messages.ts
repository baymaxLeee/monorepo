import type { FileData, ProviderOptions, ToolResultOutput } from "@ai-sdk/provider-utils";
import { convertToModelMessages, type UIMessage } from "ai";
import type {
  AssistantContent,
  FilePart,
  FileUIPart,
  ModelMessage,
  ReasoningFileUIPart,
  TextPart,
  ToolContent,
  UserContent,
} from "ai";

import { renderAgentMessage } from "../agent/prompt.js";
import { canonicalDigest } from "../protocol/canonical.js";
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
import { callTurn, conversation, isAgentMessageSource } from "../protocol/session-projection/selectors.js";
import type {
  CallRow,
  ContentPartRow,
  InteractionRow,
  ModelRunRow,
  SessionView,
} from "../protocol/session-projection/tables.js";
import { assertAnswersFollowCalls } from "./session-machine/history.js";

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
  /** Physical projection of a journal attachment, including host-authorized workspace references. */
  readonly userFileUrl?: (ref: string) => string;
  readonly prepareFile?: (
    part: FileUIPart | ReasoningFileUIPart,
    role: "assistant" | "user",
  ) => Promise<Array<TextPart | FilePart | Extract<AssistantPart, { type: "reasoning-file" }>>>;
  readonly resolveFile?: (
    input: RuntimeModelFileRequest,
  ) => Promise<RuntimeModelFile | undefined> | RuntimeModelFile | undefined;
  readonly resolveModelOutput?: (
    input: Readonly<{ call: CallRow; reference: ValueReference }>,
  ) => Promise<ModelToolOutput | undefined> | ModelToolOutput | undefined;
  readonly signApproval?: (input: RuntimeApprovalSignatureRequest) => Promise<string | undefined> | string | undefined;
}

function modelDeliveryParts(delivery: SessionView["deliveries"][string]): readonly UserPart[] {
  if (!isAgentMessageSource(delivery.source)) return delivery.parts ?? [];
  const textParts = delivery.parts?.filter((part) => part.kind === "text");
  if (!textParts?.length) return [];
  const message = textParts.map((part) => part.text).join("");
  const source = delivery.source!.agentMessage;
  return [
    {
      kind: "text",
      text: renderAgentMessage({
        taskId: source.taskId,
        taskName: source.taskName,
        sender: source.sender,
        message,
      }),
    },
  ];
}

/** Delegate only attachment hydration to the host. Calls and results remain journal-owned. */
export function modelAttachmentProjection(
  prepare: (messages: UIMessage[]) => Promise<UIMessage[]>,
  userFileUrl?: (ref: string) => string,
): SessionModelMessageProjectionOptions {
  return {
    userFileUrl,
    async prepareFile(part, role) {
      const prepared = await prepare([{ id: "attachment", role, parts: [part] }]);
      const [message] = await convertToModelMessages(prepared);
      if (!message || typeof message.content === "string") return [];
      return message.content.filter((p) => p.type === "file" || p.type === "text" || p.type === "reasoning-file");
    },
  };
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
): Promise<Array<TextPart | FilePart>> {
  if (part.kind === "text") return [{ type: "text", text: part.text }];
  if (part.unavailable === true) return [];
  const url = part.url ?? (part.ref && options.userFileUrl?.(part.ref));
  if (url !== undefined) {
    if (options.prepareFile) {
      const prepared = await options.prepareFile(
        { type: "file", url, filename: part.filename, mediaType: part.mediaType },
        "user",
      );
      return prepared.filter((item) => item.type !== "reasoning-file");
    }
    return [{ type: "file", data: new URL(url), filename: part.filename, mediaType: part.mediaType }];
  }
  const file = await options.resolveFile?.({
    filename: part.filename,
    mediaType: part.mediaType,
    ref: part.ref,
    source: "user",
  });
  if (file === undefined) {
    throw new Error(`No model file resolver handled user file ${part.ref ?? "without a ref"}`);
  }
  return [{ type: "file", ...file }];
}

async function userMessage(
  parts: readonly UserPart[],
  options: SessionModelMessageProjectionOptions,
): Promise<ModelMessage | undefined> {
  const content = (await Promise.all(parts.map((part) => projectUserPart(part, options)))).flat();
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
    content.push(...(await projectUserPart({ ...part, kind: "file" }, options)));
  }
  return content;
}

async function importedMessages(
  deliveryId: string,
  history: readonly ImportedMessage[],
  options: SessionModelMessageProjectionOptions,
  offset = 0,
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
          toolCallId: `imported:${deliveryId}:${offset + messageIndex}:${partIndex}`,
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
  if (
    (part.kind === "file" || part.kind === "reasoning-file") &&
    part.value &&
    typeof part.value === "object" &&
    "url" in part.value &&
    typeof part.value.url === "string" &&
    options.prepareFile
  ) {
    const input = {
      ...part.value,
      type: part.kind,
      mediaType: part.mediaType ?? part.value.mediaType ?? "application/octet-stream",
    } as FileUIPart | ReasoningFileUIPart;
    const [file] = await options.prepareFile(input, "assistant");
    return file && { ...file, providerOptions: metadata ?? file.providerOptions };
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

async function resultOf(call: CallRow, options: SessionModelMessageProjectionOptions) {
  return {
    type: "tool-result" as const,
    toolCallId: call.callId,
    toolName: call.capability.name,
    output: await modelCallOutput(call, options),
    ...(call.resultProviderOptions === undefined
      ? {}
      : { providerOptions: providerOptions(call.resultProviderOptions) }),
  };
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
  const outcomes = Object.values(view.calls).filter((row) => row.providerResult?.modelRunId === run.modelRunId);
  const response = [
    ...outcomes.map((row) => ({ ordinal: row.providerResult!.ordinal, type: "tool-result" as const, row })),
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
    if (part.type === "tool-result") {
      assistant.push(await resultOf(call, options));
      continue;
    }
    const callMetadata = providerOptions(call.providerOptions);
    assistant.push({
      type: "tool-call",
      toolCallId: call.callId,
      toolName: call.capability.name,
      input: structuredClone(call.inputError ? call.inputSchemaInput : (call.input ?? {})),
      ...(callMetadata === undefined ? {} : { providerOptions: callMetadata }),
      ...(call.executionOwner === "provider" &&
      (call.providerResult || call.status !== "settled" || approvalForCall(view, call))
        ? { providerExecuted: true }
        : {}),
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
    if (call.status === "settled" && !call.providerResult) tool.push(await resultOf(call, options));
  }
  const messages: ModelMessage[] = [];
  if (assistant.length > 0) messages.push({ role: "assistant", content: assistant });
  if (tool.length > 0) messages.push({ role: "tool", content: tool });
  const approvals = humanApprovalReceipts(view, calls);
  if (approvals.length > 0)
    messages.push({
      role: "user",
      content: `Execution approval records from this Session: ${JSON.stringify(approvals)}. Tool execution duration excludes the time spent waiting for these decisions.`,
    });
  return messages;
}

function humanApprovalReceipts(view: SessionView, calls: readonly CallRow[]) {
  return ordered(Object.values(view.interactions)).flatMap((interaction) => {
    if (
      interaction.request.kind === "question" ||
      interaction.request.kind === "client-result" ||
      interaction.status !== "settled" ||
      !interaction.cause ||
      !("responseId" in interaction.cause) ||
      !("callId" in interaction.subject)
    )
      return [];
    const callId = interaction.subject.callId;
    const call = calls.find((call) => call.callId === callId);
    if (!call || call.executionOwner === "provider" || call.status !== "settled") return [];
    const response = view.responses[interaction.cause.responseId];
    if (response?.outcome !== "applied" || view.deliveries[response.deliveryId]?.principal?.type !== "user") return [];
    return [
      {
        callId,
        kind: interaction.request.kind,
        outcome: interaction.outcome,
        decidedBy: "user",
        response: response.value,
      },
    ];
  });
}

/** A checkpoint can end only after a whole input or model response (including its tool results). */
export interface SessionHistoryItem {
  readonly id: string;
  readonly turnId: string;
  readonly digest: string;
  readonly role: "assistant" | "user";
  readonly source: "user" | "agent" | "history" | "model" | "host";
  project(options: SessionModelMessageProjectionOptions): Promise<ModelMessage[]>;
}

export function sessionModelHistory(view: SessionView): SessionHistoryItem[] {
  const history: SessionHistoryItem[] = [];
  for (const { turnId } of conversation(view)) {
    const timeline = [
      ...Object.values(view.deliveries)
        .filter((row) => row.turnId === turnId && row.consumedAt !== undefined)
        .map((row) => ({
          at: row.consumedAt!,
          index: row.consumedIndex!,
          kind: "delivery" as const,
          row,
        })),
      ...Object.values(view.modelRuns)
        .filter((row) => "turnId" in row.owner && row.owner.turnId === turnId)
        .map((row) => ({
          at: row.introducedAt,
          index: row.introducedIndex,
          kind: "model" as const,
          row,
        })),
    ].sort((a, b) => a.at - b.at || a.index - b.index);
    for (const entry of timeline) {
      if (entry.kind === "delivery") {
        const delivery = entry.row;
        for (const [index, imported] of (delivery.history ?? []).entries()) {
          history.push({
            id: `import:${delivery.deliveryId}:${index}`,
            turnId,
            role: imported.role,
            source: "history",
            digest: canonicalDigest(imported),
            project: (options) => importedMessages(delivery.deliveryId, [imported], options, index),
          });
        }
        const parts = modelDeliveryParts(delivery);
        if (!parts.length) continue;
        history.push({
          id: `delivery:${delivery.deliveryId}`,
          turnId,
          role: "user",
          source:
            isAgentMessageSource(delivery.source) || delivery.principal?.type === "agent"
              ? "agent"
              : delivery.principal?.type === "user"
                ? "user"
                : "host",
          digest: canonicalDigest(parts),
          async project(options) {
            const message = await userMessage(parts, options);
            return message ? [message] : [];
          },
        });
      } else {
        const run = entry.row;
        const parts = Object.values(view.contentParts).filter((part) => part.modelRunId === run.modelRunId);
        const calls = Object.values(view.calls).filter(
          (call) => "modelRunId" in call.owner && call.owner.modelRunId === run.modelRunId,
        );
        if (run.outcome === "failed" || run.outcome === "interrupted" || run.outcome === "abandoned") continue;
        const results = Object.values(view.calls)
          .filter((call) => call.providerResult?.modelRunId === run.modelRunId)
          .map((call) => ({
            callId: call.callId,
            ordinal: call.providerResult!.ordinal,
            modelOutput: call.modelOutput,
            modelOutputRef: call.modelOutputRef,
            providerOptions: call.resultProviderOptions,
          }));
        if (!parts.length && !calls.length && !results.length) continue;
        const facts = calls.map((call) => ({
          id: call.callId,
          capability: call.capability,
          ordinal: call.ordinal,
          inputDigest: call.inputDigest,
          inputSchemaInput: call.inputSchemaInput,
          inputError: call.inputError,
          executionOwner: call.executionOwner,
          providerOptions: call.providerOptions,
          ...(call.executionOwner !== "provider" || (!call.providerResult && call.status === "settled")
            ? {
                outcome: call.outcome,
                reason: call.reason,
                modelOutput: call.modelOutput,
                modelOutputRef: call.modelOutputRef,
                resultProviderOptions: call.resultProviderOptions,
              }
            : {}),
          approval: call.executionOwner === "provider" ? approvalForCall(view, call) : undefined,
        }));
        history.push({
          id: `model:${run.modelRunId}`,
          turnId,
          role: "assistant",
          source: "model",
          digest: canonicalDigest({ parts, calls: facts, results, humanApprovals: humanApprovalReceipts(view, calls) }),
          project: (options) => projectModelRun(view, run, options),
        });
      }
    }
    const direct = ordered(
      Object.values(view.contentParts).filter((part) => part.turnId === turnId && !part.modelRunId),
    );
    if (direct.length)
      history.push({
        id: `turn-content:${turnId}`,
        turnId,
        role: "assistant",
        source: "host",
        digest: canonicalDigest(direct),
        async project(options) {
          const parts = (await Promise.all(direct.map((part) => contentPart(part, options)))).filter(
            (part) => part !== undefined,
          );
          return parts.length ? [{ role: "assistant", content: parts }] : [];
        },
      });
  }
  return history;
}

export function sessionModelHistoryDigest(view: SessionView) {
  return canonicalDigest(sessionModelHistory(view).map(({ id, digest }) => [id, digest]));
}

export function historyPrefixDigest(history: readonly SessionHistoryItem[], through: string) {
  const end = history.findIndex((item) => item.id === through);
  if (end < 0) return undefined;
  return canonicalDigest(history.slice(0, end + 1).map(({ id, digest }) => [id, digest]));
}

export async function projectSessionModelMessages(
  view: SessionView,
  options: SessionModelMessageProjectionOptions = {},
): Promise<readonly ModelMessage[]> {
  const messages = (await Promise.all(sessionModelHistory(view).map((item) => item.project(options)))).flat();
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
