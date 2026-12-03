import type { ProviderMetadata, UIMessage } from "ai";

import {
  APPROVAL_ACCEPT_OPTION_ID,
  APPROVAL_DECLINE_OPTION_ID,
  interactionResponseBinding,
} from "../harness/session-machine/responses.js";
import type { JsonObject, JsonValue, UserPart } from "../protocol/session-events/index.js";
import { callTurn, conversation } from "../protocol/session-projection/selectors.js";
import type {
  CallRow,
  ContentPartRow,
  DeliveryRow,
  InteractionRow,
  SessionView,
} from "../protocol/session-projection/tables.js";
import { projectToolFiles } from "../tools/publication/artifacts.js";
import { projectToolSources } from "../tools/research/source-stream.js";

export type RuntimeUIMessage = UIMessage;

export interface RuntimeInteractionPresentationBinding {
  readonly assistantMessageId: string;
  readonly toolCallId: string;
  readonly interactionId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
  readonly status: "open" | "settled";
  readonly approvalOptions?: {
    readonly acceptOptionId: string;
    readonly declineOptionId: string;
  };
}

export interface SessionUIMessageProjectionOptions {
  readonly resolveUserFileUrl?: (part: Extract<UserPart, { readonly kind: "file" }>) => string | undefined;
  readonly resolveContentFileUrl?: (part: ContentPartRow) => string | undefined;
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
    const parts: RuntimeUIMessage["parts"] = (message.parts ?? [{ type: "text", text: message.text }]).flatMap(
      (part, partIndex): RuntimeUIMessage["parts"] => {
        if (part.type === "text") return [{ type: "text", text: part.text }];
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
      },
    );
    return {
      id: message.id ?? `${delivery.deliveryId}:imported:${index}`,
      role: message.role,
      parts,
    };
  });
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

function toolPart(view: SessionView, call: CallRow): RuntimeUIMessage["parts"][number] {
  const approval = approvalForCall(view, call.callId);
  const metadata = call.capability.metadata ?? { agent: { execution: call.executionOwner } };
  const base = {
    type: `tool-${call.capability.name}`,
    toolCallId: call.callId,
    input: call.input ?? {},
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
  if (call.status !== "settled") {
    return approval?.outcome === "accepted"
      ? ({
          ...base,
          state: "approval-responded",
          approval: { id: approval.interactionId, approved: true, reason: approval.reason },
        } as RuntimeUIMessage["parts"][number])
      : ({ ...base, state: "input-available" } as RuntimeUIMessage["parts"][number]);
  }
  if (call.outcome === "completed") {
    return {
      ...base,
      state: "output-available",
      output: call.output,
      ...(call.resultProviderOptions === undefined ? {} : { resultProviderMetadata: call.resultProviderOptions }),
      ...(approval === undefined
        ? {}
        : { approval: { id: approval.interactionId, approved: true, reason: approval.reason } }),
    } as RuntimeUIMessage["parts"][number];
  }
  if (call.outcome === "rejected" && approval?.outcome === "declined") {
    return {
      ...base,
      state: "output-denied",
      approval: { id: approval.interactionId, approved: false, reason: approval.reason },
    } as RuntimeUIMessage["parts"][number];
  }
  return {
    ...base,
    state: "output-error",
    errorText: call.error?.message ?? call.reason ?? "Tool execution failed",
    ...(call.resultProviderOptions === undefined ? {} : { resultProviderMetadata: call.resultProviderOptions }),
    ...(approval?.outcome === "accepted"
      ? { approval: { id: approval.interactionId, approved: true, reason: approval.reason } }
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

function contentParts(row: ContentPartRow, options: SessionUIMessageProjectionOptions): RuntimeUIMessage["parts"] {
  const metadata = providerMetadata(row.providerOptions);
  if ((row.kind === "text" || row.kind === "reasoning") && typeof row.value === "string") {
    return [
      row.kind === "text"
        ? {
            type: "text",
            text: row.value,
            ...(row.interrupted ? { state: "done" as const } : {}),
            ...(metadata === undefined ? {} : { providerMetadata: metadata }),
          }
        : {
            type: "reasoning",
            text: row.value,
            state: "done",
            ...(metadata === undefined ? {} : { providerMetadata: metadata }),
          },
    ];
  }
  if (row.kind === "source") return sourcePart(row.value);
  if (row.kind === "file" || row.kind === "reasoning-file") {
    const mediaType = row.mediaType ?? row.valueRef?.mediaType ?? "application/octet-stream";
    const url =
      options.resolveContentFileUrl?.(row) ??
      (typeof row.value === "string" ? `data:${mediaType};base64,${row.value}` : undefined);
    return url === undefined
      ? []
      : ([
          {
            type: row.kind,
            mediaType,
            url,
            ...(metadata === undefined ? {} : { providerMetadata: metadata }),
          },
        ] as RuntimeUIMessage["parts"]);
  }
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
  if (row.kind.startsWith("data-") && row.value !== undefined) {
    return [row.value as RuntimeUIMessage["parts"][number]];
  }
  return row.fallbackText === undefined ? [] : [{ type: "text", text: row.fallbackText }];
}

function companionParts(call: CallRow): RuntimeUIMessage["parts"] {
  if (call.status !== "settled" || call.outcome !== "completed") return [];
  const metadata = call.capability.metadata;
  return [
    ...projectToolSources(metadata, call.output).map((source): RuntimeUIMessage["parts"][number] =>
      source.sourceType === "url"
        ? {
            type: "source-url",
            sourceId: source.id,
            url: source.url,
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
    ...projectToolFiles(metadata, call.output).map((file) => ({
      type: "data-file" as const,
      id: file.file_id,
      data: file,
    })),
  ];
}

function selectedTurns(view: SessionView): ReadonlySet<string> {
  return new Set(conversation(view).map((turn) => turn.turnId));
}

function openingDelivery(view: SessionView, turnId: string, seen = new Set<string>()): DeliveryRow | undefined {
  if (seen.has(turnId)) throw new Error(`Runtime Turn cause cycle at ${turnId}`);
  seen.add(turnId);
  const turn = view.turns[turnId];
  if (turn === undefined) return undefined;
  if ("deliveryId" in turn.cause) return view.deliveries[turn.cause.deliveryId];
  return "turnId" in turn.cause ? openingDelivery(view, turn.cause.turnId, seen) : undefined;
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
    const inheritedInitial = openingDelivery(view, turn.turnId);
    const initial = inheritedInitial ?? deliveries[0];
    if (initial !== undefined) {
      messages.push(...importedMessages(initial));
      if ((initial.parts?.length ?? 0) > 0) {
        messages.push({
          id: initial.deliveryId,
          role: "user",
          parts: projectRuntimeUserParts(initial.parts ?? [], options),
        });
      }
    }

    const placed: PlacedPart[] = [];
    for (const delivery of deliveries) {
      if (delivery === initial || (delivery.parts?.length ?? 0) === 0) continue;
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
          id: delivery.deliveryId,
          parts: projectRuntimeUserParts(delivery.parts ?? [], options),
        } as RuntimeUIMessage["parts"][number],
      });
    }
    for (const content of Object.values(view.contentParts)) {
      const modelRun = content.modelRunId === undefined ? undefined : view.modelRuns[content.modelRunId];
      const turnId = content.turnId ?? (modelRun && "turnId" in modelRun.owner ? modelRun.owner.turnId : undefined);
      if (turnId !== turn.turnId) continue;
      for (const part of contentParts(content, options)) {
        placed.push({
          position: content.introducedAt,
          index: content.introducedIndex,
          rank: 0,
          ordinal: content.ordinal ?? Number.MAX_SAFE_INTEGER,
          part,
        });
      }
    }
    for (const call of Object.values(view.calls)) {
      if (callTurn(view, call) !== turn.turnId || call.outcome === "abandoned") continue;
      const parts = [toolPart(view, call), ...companionParts(call)];
      for (const [offset, part] of parts.entries()) {
        placed.push({
          position: call.introducedAt,
          index: call.introducedIndex,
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
      messages.push({ id: turn.turnId, role: "assistant", parts: placed.map((entry) => entry.part) });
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
    if (!("callId" in interaction.subject)) return [];
    const call = view.calls[interaction.subject.callId];
    const turnId = call === undefined ? undefined : callTurn(view, call);
    if (call === undefined || turnId === undefined || !selected.has(turnId)) return [];
    const response = interactionResponseBinding(sessionId, interaction);
    const optionIds = new Set(interaction.request.options?.map((option) => option.id) ?? []);
    const approvalOptions =
      interaction.request.kind === "approval" &&
      optionIds.has(APPROVAL_ACCEPT_OPTION_ID) &&
      optionIds.has(APPROVAL_DECLINE_OPTION_ID)
        ? {
            acceptOptionId: APPROVAL_ACCEPT_OPTION_ID,
            declineOptionId: APPROVAL_DECLINE_OPTION_ID,
          }
        : undefined;
    return [
      {
        assistantMessageId: turnId,
        toolCallId: call.callId,
        interactionId: response.interactionId,
        subjectRevision: response.subjectRevision,
        idempotencyKey: response.idempotencyKey,
        status: interaction.status,
        ...(approvalOptions === undefined ? {} : { approvalOptions }),
      },
    ];
  });
}
