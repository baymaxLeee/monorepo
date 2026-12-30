import type { ProviderMetadata, UIMessage } from "ai";

import { interactionResponseBinding } from "../../harness/hitl/responses.js";
import { turnUsage } from "../../harness/session-usage.js";
import {
  APPROVAL_ACCEPT_OPTION_ID,
  APPROVAL_DECLINE_OPTION_ID,
  APPROVAL_SESSION_OPTION_ID,
} from "../../protocol/session-events/families/approval.js";
import type { JsonObject, UserPart } from "../../protocol/session-events/index.js";
import { isObject } from "../../protocol/session-events/json.js";
import {
  callTurn,
  contentPartTurn,
  conversation,
  isDelegationAssignment,
  isParentInput,
} from "../../protocol/session-projection/selectors.js";
import type {
  CallRow,
  ContentPartRow,
  DeliveryRow,
  InteractionRow,
  SessionView,
  TurnRow,
} from "../../protocol/session-projection/tables.js";
import { sourceProjection, toolSources } from "../../tools/research/source-stream.js";
import { reconcileDataParts } from "./data-parts.js";
import { hasToolOutput, historicalToolMetadata, persistentPart, toolDataParts } from "./tool-presentation.js";
import { sessionTranscript, visibleDeliveryId } from "./transcript.js";

export type RuntimeUIMessage = UIMessage;

export interface RuntimeInteractionPresentationBinding {
  readonly sourceSessionId: string;
  readonly assistantMessageId: string;
  readonly toolCallId: string;
  readonly interactionId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
  readonly status: "open" | "settled";
  readonly request: InteractionRow["request"];
  readonly approvalOptions?: {
    readonly acceptOptionId: string;
    readonly declineOptionId: string;
    readonly sessionOptionId?: string;
  };
}

export interface SessionUIMessageProjectionOptions {
  readonly providerForRevision?: (revision: number) => string | undefined;
  readonly resolveUserFileUrl?: (part: Extract<UserPart, { readonly kind: "file" }>) => string | undefined;
}

function providerMetadata(value: ContentPartRow["providerOptions"]): ProviderMetadata | undefined {
  return value === undefined ? undefined : (structuredClone(value) as unknown as ProviderMetadata);
}

export function projectRuntimeUserParts(
  parts: readonly UserPart[],
  options: SessionUIMessageProjectionOptions = {},
): RuntimeUIMessage["parts"] {
  return parts.flatMap((part): RuntimeUIMessage["parts"] => {
    if (part.kind === "text") return [{ type: "text", text: part.text }];
    const url = part.url ?? options.resolveUserFileUrl?.(part);
    if (url === undefined) return [];
    return [{ type: "file", url, filename: part.filename, mediaType: part.mediaType }];
  });
}

function importedMessages(delivery: DeliveryRow, options: SessionUIMessageProjectionOptions): RuntimeUIMessage[] {
  return (delivery.history ?? []).map((message, index) => {
    const parts: RuntimeUIMessage["parts"] = message.parts.flatMap((part, partIndex): RuntimeUIMessage["parts"] => {
      if (part.type === "step-start") return [part];
      if ("data" in part) return message.role === "assistant" ? [persistentPart(part)] : [];
      if (part.type === "steering-message")
        return message.role === "assistant" ? [steeringPart(part.id, part.parts, options)] : [];
      if (part.type === "text")
        return [{ type: "text", text: part.text, ...(message.role === "assistant" && { state: "done" as const }) }];
      if (part.type === "file") {
        return projectRuntimeUserParts([{ ...part, kind: "file" }], options);
      }
      const base = {
        type: `tool-${part.name}`,
        toolMetadata: historicalToolMetadata(part),
        toolCallId: `${delivery.deliveryId}:imported:${index}:tool:${partIndex}`,
        input: part.input ?? {},
      };
      return part.error === undefined
        ? [{ ...base, state: "output-available", output: part.output } as RuntimeUIMessage["parts"][number]]
        : [{ ...base, state: "output-error", errorText: part.error } as RuntimeUIMessage["parts"][number]];
    });
    return {
      id: message.id,
      role: message.role,
      ...(message.metadata && { metadata: message.metadata }),
      parts,
    };
  });
}

function requestsApproval(request: InteractionRow["request"]): boolean {
  return request.kind === "approval" || request.kind === "network-approval" || request.kind === "permission-grant";
}

/** Bind one durable Interaction to its exact owning Session and rendered Call. */
export function projectCallInteractionBinding(
  sessionId: string,
  view: SessionView,
  interaction: InteractionRow,
): RuntimeInteractionPresentationBinding | undefined {
  if (!("callId" in interaction.subject)) return undefined;
  const call = view.calls[interaction.subject.callId];
  const turnId = call === undefined ? undefined : callTurn(view, call);
  if (call === undefined || turnId === undefined) return undefined;
  const response = interactionResponseBinding(sessionId, {
    interactionId: interaction.interactionId,
    subjectRevision: interaction.subjectRevision,
  });
  const optionIds = new Set(interaction.request.options?.map((option) => option.id) ?? []);
  const approvalOptions =
    requestsApproval(interaction.request) &&
    optionIds.has(APPROVAL_ACCEPT_OPTION_ID) &&
    optionIds.has(APPROVAL_DECLINE_OPTION_ID)
      ? {
          acceptOptionId: APPROVAL_ACCEPT_OPTION_ID,
          declineOptionId: APPROVAL_DECLINE_OPTION_ID,
          ...((interaction.request.kind === "approval" || interaction.request.kind === "network-approval") &&
          optionIds.has(APPROVAL_SESSION_OPTION_ID)
            ? { sessionOptionId: APPROVAL_SESSION_OPTION_ID }
            : {}),
        }
      : undefined;
  return {
    sourceSessionId: sessionId,
    assistantMessageId: turnId,
    toolCallId: call.callId,
    interactionId: response.interactionId,
    subjectRevision: response.subjectRevision,
    idempotencyKey: response.idempotencyKey,
    status: interaction.status,
    request: interaction.request,
    ...(approvalOptions === undefined ? {} : { approvalOptions }),
  };
}

function approvalForCall(view: SessionView, callId: string): InteractionRow | undefined {
  return Object.values(view.interactions)
    .filter(
      (interaction) =>
        interaction.request.kind === "approval" &&
        "callId" in interaction.subject &&
        interaction.subject.callId === callId,
    )
    .sort((left, right) => left.introducedAt - right.introducedAt || left.introducedIndex - right.introducedIndex)
    .at(-1);
}

export function toolPart(view: SessionView, call: CallRow): RuntimeUIMessage["parts"][number] {
  const approval = approvalForCall(view, call.callId);
  const metadata = call.capability.metadata ?? { agent: { execution: call.executionOwner } };
  const base = {
    type: `tool-${call.capability.name}`,
    toolCallId: call.callId,
    input: call.inputError ? call.inputSchemaInput : (call.input ?? {}),
    ...(call.capability.label === undefined ? {} : { title: call.capability.label }),
    toolMetadata:
      "callId" in call.owner
        ? {
            ...metadata,
            agent: { ...(isObject(metadata.agent) && metadata.agent), parentCallId: call.owner.callId },
          }
        : metadata,
    ...(call.executionOwner === "provider" ? { providerExecuted: true } : {}),
    ...(call.providerOptions === undefined ? {} : { callProviderMetadata: call.providerOptions }),
  };
  if (approval?.status === "open") {
    return {
      ...base,
      state: "approval-requested",
      approval: { id: approval.interactionId, requestReason: approval.request.prompt },
    } as RuntimeUIMessage["parts"][number];
  }
  if (call.status !== "settled" && call.taskId && view.tasks[call.taskId]) {
    const task = view.tasks[call.taskId]!;
    return {
      ...base,
      state: "output-available",
      preliminary: true,
      output: { taskId: task.taskId, name: task.name, status: task.status },
    } as RuntimeUIMessage["parts"][number];
  }
  if (call.status !== "settled") {
    return approval?.outcome === "accepted"
      ? ({
          ...base,
          state: "approval-responded",
          approval: {
            id: approval.interactionId,
            requestReason: approval.request.prompt,
            approved: true,
            reason: approval.reason,
          },
        } as RuntimeUIMessage["parts"][number])
      : ({ ...base, state: "input-available" } as RuntimeUIMessage["parts"][number]);
  }
  if (hasToolOutput(call)) {
    return {
      ...base,
      state: "output-available",
      output: call.program ? { status: call.outcome } : call.output,
      ...(call.resultProviderOptions === undefined ? {} : { resultProviderMetadata: call.resultProviderOptions }),
      ...(approval?.outcome !== "accepted"
        ? {}
        : {
            approval: {
              id: approval.interactionId,
              requestReason: approval.request.prompt,
              approved: true,
              reason: approval.reason,
            },
          }),
    } as RuntimeUIMessage["parts"][number];
  }
  if (call.outcome === "rejected" && approval?.outcome === "declined") {
    return {
      ...base,
      state: "output-denied",
      approval: {
        id: approval.interactionId,
        requestReason: approval.request.prompt,
        approved: false,
        reason: approval.reason,
      },
    } as RuntimeUIMessage["parts"][number];
  }
  return {
    ...base,
    state: "output-error",
    errorText: call.error?.message ?? call.reason ?? "Tool execution failed",
    ...(call.resultProviderOptions === undefined ? {} : { resultProviderMetadata: call.resultProviderOptions }),
    ...(approval?.outcome === "accepted"
      ? {
          approval: {
            id: approval.interactionId,
            requestReason: approval.request.prompt,
            approved: true,
            reason: approval.reason,
          },
        }
      : {}),
  } as RuntimeUIMessage["parts"][number];
}

function sourcePart(value: unknown): RuntimeUIMessage["parts"] {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) return [];
  const source = value as Record<string, unknown>;
  if (source.type !== "source") return [];
  if (source.sourceType === "url" && typeof source.url === "string" && typeof source.id === "string") {
    return [
      {
        type: "source-url",
        sourceId: source.id,
        url: source.url,
        ...(source.providerMetadata && typeof source.providerMetadata === "object"
          ? { providerMetadata: source.providerMetadata as ProviderMetadata }
          : {}),
        ...(typeof source.title === "string" ? { title: source.title } : {}),
      },
    ];
  }
  if (source.sourceType === "document" && typeof source.id === "string") {
    return [
      {
        type: "source-document",
        sourceId: source.id,
        mediaType: typeof source.mediaType === "string" ? source.mediaType : "application/octet-stream",
        title: typeof source.title === "string" ? source.title : "Source",
        ...(typeof source.filename === "string" ? { filename: source.filename } : {}),
        ...(source.providerMetadata && typeof source.providerMetadata === "object"
          ? { providerMetadata: source.providerMetadata }
          : {}),
      } as RuntimeUIMessage["parts"][number],
    ];
  }
  return [];
}

function contentParts(row: ContentPartRow): RuntimeUIMessage["parts"] {
  const metadata = providerMetadata(row.providerOptions);
  if ((row.kind === "text" || row.kind === "reasoning") && typeof row.value === "string") {
    return [
      row.kind === "text"
        ? {
            type: "text",
            text: row.value,
            state: "done",
            ...(metadata === undefined ? {} : { providerMetadata: metadata }),
          }
        : {
            type: "reasoning",
            id: row.partId,
            text: row.value,
            state: "done",
            ...(metadata === undefined ? {} : { providerMetadata: metadata }),
          },
    ];
  }
  if (row.kind === "source") return sourcePart(row.value);
  if (row.kind === "file" || row.kind === "reasoning-file")
    return [row.value as unknown as Extract<RuntimeUIMessage["parts"][number], { type: "file" | "reasoning-file" }>];
  if (row.kind === "custom" && row.value !== undefined) {
    const value =
      row.value !== null && typeof row.value === "object" && !Array.isArray(row.value)
        ? (row.value as JsonObject)
        : undefined;
    const kind = value?.kind;
    if (typeof kind !== "string" || !kind.includes(".")) return [];
    return [
      {
        type: "custom",
        kind: kind as `${string}.${string}`,
        ...(metadata === undefined ? {} : { providerMetadata: metadata }),
      },
    ];
  }
  return [];
}

/** A stream commit and a history projection both read each new file batch
 * exactly once. Only citations need earlier Calls from this Turn. */
export function turnCompanions(view: SessionView, turnId: string) {
  let sources: ReturnType<typeof turnToolSources> | undefined;
  return (call: CallRow): RuntimeUIMessage["parts"] => {
    if (call.status !== "settled") return [];
    const metadata = call.capability.metadata;
    const citations = sourceProjection(metadata)
      ? ((sources ??= turnToolSources(view, turnId)).get(call.callId) ?? [])
      : [];
    return [...citations, ...toolDataParts(call)];
  };
}

/** Tool citations use their first appearance in the Turn, including provider citations. */
function turnToolSources(view: SessionView, turnId: string): Map<string, RuntimeUIMessage["parts"]> {
  const native = Object.values(view.contentParts)
    .filter((row) => row.kind === "source" && contentPartTurn(view, row) === turnId)
    .sort((a, b) => a.introducedAt - b.introducedAt || a.introducedIndex - b.introducedIndex);
  const settled = Object.values(view.calls)
    .filter((call) => call.status === "settled" && callTurn(view, call) === turnId)
    .sort((a, b) => a.closedAt! - b.closedAt! || a.closedIndex! - b.closedIndex!);
  const seen = new Set<string>();
  const result = new Map<string, RuntimeUIMessage["parts"]>();
  let next = 0;
  for (const call of settled) {
    const projection = sourceProjection(call.capability.metadata);
    if (!projection) continue;
    while (next < native.length) {
      const row = native[next]!;
      if (
        row.introducedAt > call.closedAt! ||
        (row.introducedAt === call.closedAt && row.introducedIndex > call.closedIndex!)
      )
        break;
      for (const part of sourcePart(row.value)) if ("sourceId" in part) seen.add(part.sourceId);
      next++;
    }
    result.set(
      call.callId,
      toolSources(projection, call.output)
        .flatMap(sourcePart)
        .filter((part) => {
          if (!("sourceId" in part)) return true;
          if (seen.has(part.sourceId)) return false;
          seen.add(part.sourceId);
          return true;
        }),
    );
  }
  return result;
}

function selectedTurns(view: SessionView): ReadonlySet<string> {
  return new Set(conversation(view).map((turn) => turn.turnId));
}

function steeringPart(id: string, parts: readonly UserPart[], options: SessionUIMessageProjectionOptions) {
  return {
    type: "steering-message",
    id,
    parts: projectRuntimeUserParts(parts, options),
  } as RuntimeUIMessage["parts"][number];
}

/** Canonical journal-to-UI projection shared by Cloud and Desktop. */
export function projectSessionUIMessages(
  view: SessionView,
  options: SessionUIMessageProjectionOptions = {},
): RuntimeUIMessage[] {
  const messages: RuntimeUIMessage[] = [];
  for (const entry of sessionTranscript(view)) {
    if (entry.type === "history") {
      // Inherited context is model input, never part of a child transcript.
      if (!isParentInput(view, entry.delivery)) messages.push(...importedMessages(entry.delivery, options));
    } else if (entry.type === "user") {
      // The parent tool input owns the opening bubble. Keep actual follow-ups.
      if (isDelegationAssignment(entry.delivery)) continue;
      messages.push({
        id: entry.delivery.deliveryId,
        role: "user",
        parts: projectRuntimeUserParts(entry.delivery.parts ?? [], options),
      });
    } else {
      const metadata = assistantMetadata(view, entry.turnId, options);
      const companions = turnCompanions(view, entry.turnId);
      const parts = entry.parts.flatMap((part): RuntimeUIMessage["parts"] => {
        switch (part.type) {
          case "step-start":
            return [part];
          case "content":
            return contentParts(part.row);
          case "call":
            return [toolPart(view, part.call)];
          case "result":
            return companions(part.call);
          case "publication":
            return [part.file];
          case "supplement":
            return [steeringPart(visibleDeliveryId(part.delivery), part.delivery.parts ?? [], options)];
        }
      });
      messages.push({
        id: entry.turnId,
        role: "assistant",
        parts: reconcileDataParts(parts),
        ...(metadata && { metadata }),
      });
    }
  }
  return messages;
}

/** Exact durable Interaction response bindings for the projected conversation. */
export function projectSessionInteractionBindings(
  sessionId: string,
  view: SessionView,
): RuntimeInteractionPresentationBinding[] {
  const selected = selectedTurns(view);
  return Object.values(view.interactions).flatMap((interaction) => {
    const binding = projectCallInteractionBinding(sessionId, view, interaction);
    return binding !== undefined && selected.has(binding.assistantMessageId) ? [binding] : [];
  });
}

/** Only errors with an explicit public presentation may supply text to a client. */
export function turnNotice(turn: TurnRow) {
  if (turn.outcome !== "failed") return;
  const error = turn.error;
  const failure = (code: string, message: string) => ({ level: "error" as const, code, message });
  switch (error?.code) {
    case "USER_TOKEN_QUOTA_EXCEEDED":
    case "USER_TOKEN_QUOTA_EXHAUSTED":
    case "USER_TOKEN_QUOTA_RESERVED":
    case "USER_TOKEN_QUOTA_UNAVAILABLE":
      return { level: "warning" as const, code: error.code, message: error.message };
    case "model_connection_failed":
    case "model_retry_exhausted":
    case "model_stream_interrupted":
    case "model_request_too_large":
    case "model_request_rejected":
    case "context_length_exceeded":
      return failure(error.code, error.message);
  }
  if (error?.name === "ContextCompactionIneffectiveError")
    return failure("context_compaction_ineffective", `上下文压缩失败（${error.message}）`);
  const stage = turn.modelRunCount ? "模型执行" : "会话准备";
  const code = error?.code && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.code) ? error.code : "TURN_FAILED";
  return failure(code, `${stage}失败（${code}，轮次 ${turn.turnId}）`);
}

export function assistantMetadata(
  view: SessionView,
  turnId: string,
  options: SessionUIMessageProjectionOptions,
  initialModel?: { providerId: string; model: string },
) {
  const turn = view.turns[turnId]!;
  const notice = turnNotice(turn);
  const models = Object.values(view.modelRuns)
    .filter((run) => "turnId" in run.owner && run.owner.turnId === turn.turnId)
    .sort((a, b) => a.introducedAt - b.introducedAt);
  const latest = models.at(-1);
  const providerId = latest && options.providerForRevision?.(latest.settingsRevision);
  const model = providerId && latest?.modelId ? { providerId, model: latest.modelId } : initialModel;
  const usage = turnUsage(view, turn.turnId);
  return model
    ? {
        runId: turn.turnId,
        ...model,
        responseId: latest?.generationId ?? null,
        parentResponseId: null,
        historyRevision: turn.introducedAt,
        startedAt: turn.startedAt,
        ...(notice && { notice }),
        status:
          turn.status === "running"
            ? "streaming"
            : turn.outcome === "completed"
              ? "completed"
              : turn.outcome === "cancelled"
                ? "cancelled"
                : "failed",
        ...(usage && {
          usage: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.inputTokens + usage.outputTokens,
            cachedInputTokens: usage.cacheReadTokens,
            reasoningTokens: usage.reasoningTokens ?? null,
          },
        }),
        ...(turn.outcome === "cancelled"
          ? { finishReason: "interrupted" }
          : turn.outcome === "failed"
            ? { finishReason: notice?.level === "warning" ? "other" : "error" }
            : latest?.finishReason && { finishReason: latest.finishReason }),
        ...(turn.endedAt && {
          completedAt: turn.endedAt,
          durationMs: Date.parse(turn.endedAt) - Date.parse(turn.startedAt),
        }),
      }
    : notice
      ? { notice }
      : undefined;
}
