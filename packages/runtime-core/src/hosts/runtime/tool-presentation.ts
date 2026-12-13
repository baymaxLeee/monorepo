import { z } from "zod";

import { chatDataPartSchemas, publishedWorkspaceFileSchema } from "../../protocol/generated/chat-ui.js";
import type { ImportedToolPart, JsonValue } from "../../protocol/session-events/index.js";
import type { CallRow } from "../../protocol/session-projection/tables.js";
import { isToolOutcome, toolOutcomeData } from "../../tools/core/outcome.js";
import { fileDataParts, publishesFiles } from "../../tools/publication/artifacts.js";

export function hasToolOutput(call: CallRow): boolean {
  return (
    call.outcome === "completed" ||
    (call.outcome === "failed" && isToolOutcome(call.output) && call.output.status === "partial")
  );
}

/** The same pure projection serves a live settlement, a reconnect and a detached transcript. */
export function toolDataParts(call: CallRow, localWorkspaceRoot?: string) {
  if (call.status !== "settled" || call.executionOwner === "provider" || !hasToolOutput(call)) return [];
  const metadata = call.capability.metadata;
  const agent = metadata?.agent;
  const localWrite =
    localWorkspaceRoot &&
    call.executionOwner === "runtime" &&
    agent &&
    typeof agent === "object" &&
    "source" in agent &&
    agent.source === "builtin"
      ? { root: localWorkspaceRoot, tool: call.capability.name }
      : undefined;
  return fileDataParts(call.output, metadata, localWrite);
}

export type PublicationBinding = (fileId: string) => { file_id: string; etag: string };

export function historicalToolMetadata(part: ImportedToolPart) {
  return {
    agent: {
      historical: true,
      ...(part.error === undefined && publishesFiles(part.toolMetadata) && { uiKind: "artifact" }),
    },
  };
}

// This is the allowlist of persistent product data. Transient UI events never cross this boundary.
const publishedFile = z
  .strictObject({
    type: z.literal("data-file"),
    id: z.string().min(1),
    data: chatDataPartSchemas.file,
  })
  .refine((part) => part.id === part.data.file_id);

export function persistentPart(part: unknown, publication?: PublicationBinding) {
  const file = publishedFile.parse(part);
  if (!publication) return file;
  const data = { ...file.data, ...publication(file.id) };
  return publishedFile.parse({ type: file.type, id: data.file_id, data });
}

function bindFiles(value: JsonValue, publication: PublicationBinding): JsonValue {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("files" in value) || !Array.isArray(value.files))
    return value;
  const files = value.files.map((entry: JsonValue) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const file = publishedWorkspaceFileSchema.safeParse(entry);
    return file.success ? { ...entry, ...publication(file.data.file_id) } : entry;
  });
  return { ...value, files };
}

function bindOutput(value: JsonValue, publication: PublicationBinding): JsonValue {
  if (value && typeof value === "object" && "data" in value && toolOutcomeData(value) !== undefined) {
    return { ...value, data: bindFiles(value.data, publication) };
  }
  return bindFiles(value, publication);
}

/** Only host-owned artifact tools carry the identity binding into another fork. */
export function bindToolPart(part: ImportedToolPart, publication?: PublicationBinding): ImportedToolPart {
  if (part.error !== undefined) return part;
  const { toolMetadata, output, modelOutput, ...rest } = part;
  if (!publication || !publishesFiles(toolMetadata)) {
    return { ...rest, output, ...(modelOutput && { modelOutput }) };
  }
  return {
    ...rest,
    toolMetadata: { agent: { uiKind: "artifact" } },
    output: bindOutput(output, publication),
    ...(modelOutput && {
      modelOutput:
        modelOutput.type === "json"
          ? { ...modelOutput, value: bindOutput(modelOutput.value, publication) }
          : modelOutput,
    }),
  };
}
