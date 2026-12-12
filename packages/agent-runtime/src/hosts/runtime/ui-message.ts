import type { JSONObject } from "@ai-sdk/provider";
import type { ProviderMetadata, UIMessage } from "ai";

import { interactionResponseBinding } from "../../harness/hitl/responses.js";
import { turnUsage } from "../../harness/session-usage.js";
import {
  APPROVAL_ACCEPT_OPTION_ID,
  APPROVAL_DECLINE_OPTION_ID,
  APPROVAL_SESSION_OPTION_ID,
} from "../../protocol/session-events/families/approval.js";
import type { JsonObject, JsonValue, UserPart } from "../../protocol/session-events/index.js";
import {
  callTurn,
  contentPartTurn,
  conversation,
  isAgentMessageSource,
  isTurnFollowUp,
  isVisibleAgentMessage,
  openingDelivery,
} from "../../protocol/session-projection/selectors.js";
import type {
  CallRow,
  ContentPartRow,
  DeliveryRow,
  InteractionRow,
  SessionView,
  TurnRow,
} from "../../protocol/session-projection/tables.js";
import { fileDataChunks } from "../../tools/publication/artifacts.js";
import { projectToolSources } from "../../tools/research/source-stream.js";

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
  readonly localWorkspaceRoot?: string;
  readonly providerForRevision?: (revision: number) => string | undefined;
  readonly resolveUserFileUrl?: (part: Extract<UserPart, { readonly kind: "file" }>) => string | undefined;
}

interface PlacedPart {
  readonly position: number;
  readonly index: number;
  readonly rank: number;
  readonly ordinal: number;
  readonly part: RuntimeUIMessage["parts"][number];
}

function providerMetadata(value: ContentPartRow["providerOptions"]): ProviderMetadata | undefined {
  return value === undefined ? undefined : (structuredClone(value) as unknown as ProviderMetadata);
}

export function visibleDeliveryId(delivery: Pick<DeliveryRow, "deliveryId" | "source">): string {
  return isVisibleAgentMessage(delivery.source)
    ? `agent-message-${delivery.source!.agentMessage.sender}:${delivery.deliveryId}`
    : delivery.deliveryId;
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

function importedMessages(delivery: DeliveryRow): RuntimeUIMessage[] {
  return (delivery.history ?? []).map((message, index) => {
    const parts: RuntimeUIMessage["parts"] = message.parts.flatMap((part, partIndex): RuntimeUIMessage["parts"] => {
      if (part.type === "step-start") return [part];
      if (part.type === "text")
        return [{ type: "text", text: part.text, ...(message.role === "assistant" && { state: "done" as const }) }];
      if (part.type === "file") {
        return part.url === undefined
          ? []
          : [{ type: "file", url: part.url, filename: part.filename, mediaType: part.mediaType }];
      }
      const base = {
        type: `tool-${part.name}`,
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
    toolMetadata: metadata,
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
  if (call.outcome === "completed") {
    return {
      ...base,
      state: "output-available",
      output: call.output,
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

function sourcePart(value: JsonValue | undefined): RuntimeUIMessage["parts"] {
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

export function companionParts(call: CallRow, options: SessionUIMessageProjectionOptions): RuntimeUIMessage["parts"] {
  if (call.status !== "settled") return [];
  const metadata = call.capability.metadata;
  const localWrite =
    options.localWorkspaceRoot &&
    call.executionOwner === "runtime" &&
    metadata?.agent &&
    typeof metadata.agent === "object" &&
    "source" in metadata.agent &&
    metadata.agent.source === "builtin" &&
    ["write_file", "apply_patch"].includes(call.capability.name)
      ? { root: options.localWorkspaceRoot, tool: call.capability.name }
      : undefined;
  return [
    ...projectToolSources(metadata, call.output).map((source): RuntimeUIMessage["parts"][number] =>
      source.sourceType === "url"
        ? {
            type: "source-url",
            sourceId: source.id,
            url: source.url,
            ...(source.providerMetadata && typeof source.providerMetadata === "object"
              ? { providerMetadata: source.providerMetadata as ProviderMetadata }
              : {}),
            title: source.title,
          }
        : {
            type: "source-document",
            sourceId: source.id,
            mediaType: source.mediaType,
            title: source.title,
            filename: source.filename,
            providerMetadata: source.providerMetadata,
          },
    ),
    ...fileDataChunks(
      {
        type: "tool-output-available",
        toolCallId: call.callId,
        output: call.output,
        toolMetadata: metadata as JSONObject,
      },
      localWrite,
    ).map((chunk) => chunk as RuntimeUIMessage["parts"][number]),
  ];
}

/** Tool citations use their first appearance in the Turn, including provider citations. */
export function turnCompanions(
  view: SessionView,
  turnId: string,
  options: SessionUIMessageProjectionOptions,
): Map<string, RuntimeUIMessage["parts"]> {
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
      companionParts(call, options).filter((part) => {
        if (!("sourceId" in part)) return true;
        if (seen.has(part.sourceId)) return false;
        seen.add(part.sourceId);
        return true;
      }),
    );
  }
  return result;
}

function materializeParts(placed: PlacedPart[]): RuntimeUIMessage["parts"] {
  const parts: RuntimeUIMessage["parts"] = [];
  const files = new Map<string, number>();
  for (const { part } of placed) {
    if (part.type === "data-file" && part.id) {
      const index = files.get(part.id);
      if (index !== undefined) {
        parts[index] = part;
        continue;
      }
      files.set(part.id, parts.length);
    }
    parts.push(part);
  }
  return parts;
}

function selectedTurns(view: SessionView): ReadonlySet<string> {
  return new Set(conversation(view).map((turn) => turn.turnId));
}

/** Canonical journal-to-UI projection shared by Cloud and Desktop. */
export function projectSessionUIMessages(
  view: SessionView,
  options: SessionUIMessageProjectionOptions = {},
): RuntimeUIMessage[] {
  const messages: RuntimeUIMessage[] = [];
  for (const turn of conversation(view)) {
    const deliveries = Object.values(view.deliveries)
      .filter((delivery) => delivery.turnId === turn.turnId)
      .sort(
        (left, right) =>
          (left.consumedAt ?? left.introducedAt) - (right.consumedAt ?? right.introducedAt) ||
          (left.consumedIndex ?? left.introducedIndex) - (right.consumedIndex ?? right.introducedIndex),
      );
    const initial = openingDelivery(view, turn.turnId);
    if (initial !== undefined) {
      messages.push(...importedMessages(initial));
      if (
        (initial.parts?.length ?? 0) > 0 &&
        (isVisibleAgentMessage(initial.source) || !isAgentMessageSource(initial.source))
      ) {
        messages.push({
          id: initial.deliveryId,
          role: "user",
          parts: projectRuntimeUserParts(initial.parts ?? [], options),
        });
      }
    }

    const placed: PlacedPart[] = [];
    for (const model of Object.values(view.modelRuns)) {
      if ("turnId" in model.owner && model.owner.turnId === turn.turnId && model.status !== "requested") {
        placed.push({
          position: model.introducedAt,
          index: model.introducedIndex,
          rank: -1,
          ordinal: -1,
          part: { type: "step-start" },
        });
      }
    }
    for (const delivery of deliveries) {
      if (
        delivery === initial ||
        (!isTurnFollowUp(delivery.source, turn.turnId) && !isVisibleAgentMessage(delivery.source)) ||
        !delivery.parts?.length
      )
        continue;
      if (
        delivery.status === "settled" &&
        (delivery.outcome === "ignored" || delivery.outcome === "refused" || delivery.outcome === "failed")
      ) {
        continue;
      }
      placed.push({
        position: delivery.consumedAt ?? delivery.introducedAt,
        index: delivery.consumedIndex ?? delivery.introducedIndex,
        rank: 2,
        ordinal: 0,
        part: {
          type: "steering-message",
          id: visibleDeliveryId(delivery),
          parts: projectRuntimeUserParts(delivery.parts ?? [], options),
        } as RuntimeUIMessage["parts"][number],
      });
    }
    for (const content of Object.values(view.contentParts)) {
      const modelRun = content.modelRunId === undefined ? undefined : view.modelRuns[content.modelRunId];
      const turnId = content.turnId ?? (modelRun && "turnId" in modelRun.owner ? modelRun.owner.turnId : undefined);
      if (turnId !== turn.turnId) continue;
      for (const part of contentParts(content)) {
        placed.push({
          position: content.introducedAt,
          index: content.introducedIndex,
          rank: 0,
          ordinal: content.ordinal ?? Number.MAX_SAFE_INTEGER,
          part,
        });
      }
    }
    const companions = turnCompanions(view, turn.turnId, options);
    for (const call of Object.values(view.calls)) {
      if (callTurn(view, call) !== turn.turnId || call.outcome === "abandoned") continue;
      const parts = [toolPart(view, call), ...(companions.get(call.callId) ?? [])];
      for (const [offset, part] of parts.entries()) {
        placed.push({
          position: offset === 0 ? call.introducedAt : call.closedAt!,
          index: offset === 0 ? call.introducedIndex : call.closedIndex!,
          rank: 1,
          ordinal: call.ordinal + offset / 1000,
          part,
        });
      }
    }
    placed.sort(
      (left, right) =>
        left.position - right.position ||
        left.ordinal - right.ordinal ||
        left.rank - right.rank ||
        left.index - right.index,
    );
    if (placed.length > 0 || turn.status === "running" || turn.status === "settled") {
      const metadata = assistantMetadata(view, turn.turnId, options);
      messages.push({
        id: turn.turnId,
        role: "assistant",
        parts: materializeParts(placed),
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
    case "model_stream_interrupted":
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
          startedAt: turn.startedAt,
          completedAt: turn.endedAt,
          durationMs: Date.parse(turn.endedAt) - Date.parse(turn.startedAt),
        }),
      }
    : notice
      ? { notice }
      : undefined;
}
