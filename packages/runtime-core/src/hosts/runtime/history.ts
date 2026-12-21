import { isDeepStrictEqual } from "node:util";

import { importedModelOutput } from "../../protocol/session-events/families/delivery.js";
import type {
  ImportedFilePart,
  ImportedMessage,
  ImportedPart,
  ImportedToolPart,
  UserPart,
} from "../../protocol/session-events/index.js";
import { conversation, openingDelivery } from "../../protocol/session-projection/selectors.js";
import type { CallRow, SessionView } from "../../protocol/session-projection/tables.js";
import { reconcileDataParts } from "./data-parts.js";
import {
  deliveredPublications,
  toolDataParts,
  bindToolPart,
  hasToolOutput,
  persistentPart,
  type PublicationBinding,
} from "./tool-presentation.js";
import { sessionTranscript, visibleDeliveryId } from "./transcript.js";

/** Only consumed child receipts in the selected prefix can require a separate file owner.
 * An imported prefix already belongs to its current Session. */
export function delegatedPublicationIds(view: SessionView, through: string) {
  const turns = new Set<string>();
  for (const turn of conversation(view)) {
    if (openingDelivery(view, turn.turnId)?.history?.some((message) => message.id === through)) break;
    turns.add(turn.turnId);
    if (turn.turnId === through) break;
  }
  const ids = new Set<string>();
  for (const delivery of Object.values(view.deliveries)) {
    if (delivery.turnId && turns.has(delivery.turnId))
      for (const file of deliveredPublications(delivery)) ids.add(file.id);
  }
  return [...ids];
}

interface ForkOptions {
  through: string;
  attachmentRef(file: Pick<ImportedFilePart, "ref" | "url">): string | undefined;
  publication?: PublicationBinding;
}

function attachment(file: Omit<ImportedFilePart, "type">, options?: ForkOptions): ImportedFilePart {
  const ref = options?.attachmentRef(file);
  return {
    type: "file",
    mediaType: file.mediaType,
    filename: file.filename,
    ...(file.size !== undefined && { size: file.size }),
    ...(ref ? { ref } : file.url && /^https?:\/\//i.test(file.url) ? { url: file.url } : { unavailable: true }),
  };
}

function steering(id: string, parts: readonly UserPart[], options?: ForkOptions): ImportedPart {
  return {
    type: "steering-message",
    id,
    parts: parts.map((part) => {
      if (part.kind === "text") return part;
      const { type, ...file } = attachment(part, options);
      return { kind: type, ...file };
    }),
  };
}

function importCall(call: CallRow, options?: ForkOptions): ImportedToolPart {
  if (!call.modelOutput && ("modelRunId" in call.owner || call.modelOutputRef)) {
    throw new Error(`Cannot import Call ${call.callId} without its frozen model output`);
  }
  const input = call.inputError ? call.inputSchemaInput : call.input;
  const base = { type: "tool" as const, name: call.capability.name, ...(input !== undefined && { input }) };
  const part: ImportedToolPart = hasToolOutput(call)
    ? {
        ...base,
        output: call.output ?? null,
        ...(call.executionOwner !== "provider" && { toolMetadata: call.capability.metadata }),
      }
    : { ...base, error: call.error?.message ?? call.reason ?? "Tool execution failed" };
  if (call.modelOutput && !isDeepStrictEqual(call.modelOutput, importedModelOutput(part))) {
    return bindToolPart({ ...part, modelOutput: call.modelOutput }, options?.publication);
  }
  return bindToolPart(part, options?.publication);
}

function rebind(part: ImportedPart, role: ImportedMessage["role"], options?: ForkOptions): ImportedPart[] {
  if (part.type === "file") return [attachment(part, options)];
  if (part.type === "text") return [part];
  if (role !== "assistant") return [];
  if ("data" in part) return options ? [persistentPart(part, options.publication)] : [];
  if (part.type === "steering-message") return [steering(part.id, part.parts, options)];
  if (part.type === "tool") return [bindToolPart(part, options?.publication)];
  return [part];
}

/** Read the selected journal prefix without reconstructing model receipts from rendered tool cards.
 * A child prefix has no private attachment binding and carries no presentation data.
 */
export function importedSessionHistory(view: SessionView, sourceId: string, options?: ForkOptions): ImportedMessage[] {
  const history: ImportedMessage[] = [];
  function append(id: string, role: ImportedMessage["role"], parts: readonly ImportedPart[]) {
    history.push({
      id,
      role,
      parts,
      ...(role === "assistant" && { metadata: { fork: { conversationId: sourceId, messageId: id } } }),
    });
    return id === options?.through;
  }
  for (const entry of sessionTranscript(view)) {
    if (entry.type === "history") {
      for (const message of entry.delivery.history ?? []) {
        if (
          append(
            message.id,
            message.role,
            message.parts.flatMap((p) => rebind(p, message.role, options)),
          )
        )
          return history;
      }
    } else if (entry.type === "user") {
      const parts = (entry.delivery.parts ?? []).map(
        (part): ImportedPart => (part.kind === "text" ? { type: "text", text: part.text } : attachment(part, options)),
      );
      if (append(entry.delivery.deliveryId, "user", parts)) return history;
    } else {
      const parts = entry.parts.flatMap((part): ImportedPart[] => {
        if (part.type === "call")
          return !part.call.program && part.call.status === "settled" ? [importCall(part.call, options)] : [];
        if (part.type === "publication") return options ? [part.file] : [];
        if (part.type === "supplement")
          return [steering(visibleDeliveryId(part.delivery), part.delivery.parts ?? [], options)];
        if (part.type === "step-start") return [part];
        if (part.type === "result") return options ? toolDataParts(part.call) : [];
        const { kind, value } = part.row;
        if (kind === "text" && typeof value === "string") return [{ type: "text", text: value }];
        if (
          kind === "file" &&
          value &&
          typeof value === "object" &&
          "mediaType" in value &&
          typeof value.mediaType === "string"
        ) {
          return [
            attachment(
              {
                mediaType: value.mediaType,
                filename: "filename" in value && typeof value.filename === "string" ? value.filename : undefined,
                url: "url" in value && typeof value.url === "string" ? value.url : undefined,
              },
              options,
            ),
          ];
        }
        return [];
      });
      const bound = reconcileDataParts(
        parts.map((part) => ("data" in part ? persistentPart(part, options?.publication) : part)),
      );
      if (append(entry.turnId, "assistant", bound)) return history;
    }
  }
  return options ? [] : history;
}
