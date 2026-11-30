import type { PersistedThreadItemContent } from "../infrastructure/persistence/schema.js";
import { sessionFileIdFromUrl, sessionFileUrl } from "./agent/context/file-parts.js";
import { cancelPlanOutput, hasNonTerminalOutput } from "./agent/runs/cancellation.js";
import { ConflictError } from "./errors.js";

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function forkMessageContent(
  content: PersistedThreadItemContent,
  input: {
    sourceId: string;
    sessionId: string;
    messageId: string;
    fileIds: Record<string, string>;
  },
): PersistedThreadItemContent {
  const { sourceId, sessionId, fileIds } = input;
  const sourceMetadata = record(content.metadata) ? content.metadata : {};
  const sourceFork = record(sourceMetadata.fork) ? sourceMetadata.fork : {};
  const turnId = typeof sourceFork.turnId === "string" ? sourceFork.turnId : sourceMetadata.runId;
  const providerId = typeof sourceFork.providerId === "string" ? sourceFork.providerId : sourceMetadata.providerId;
  const model = typeof sourceFork.model === "string" ? sourceFork.model : sourceMetadata.model;
  function remap(value: unknown, key = ""): unknown {
    if (Array.isArray(value)) return value.map((entry) => remap(entry, key));
    if (record(value))
      return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, remap(entry, name)]));
    if (typeof value !== "string") return value;
    if (key === "file_id" || key === "fileId") return fileIds[value] ?? value;
    if (key === "url") {
      const filePrefix = `/sessions/${sourceId}/files/`;
      const fileId = sessionFileIdFromUrl(value, sourceId);
      if (value.includes(filePrefix)) {
        if (!fileId || !fileIds[fileId]) throw new ConflictError("历史文件已不可用，无法创建完整分支");
        return sessionFileUrl(sessionId, fileIds[fileId]!);
      }
      return value;
    }
    return value;
  }
  const parts = content.parts.flatMap((part) => {
    if (!record(part)) return [part];
    // Execution requests and approval continuations are historical in a fork.
    // Preserve their visible context without carrying an executable request.
    const copy = remap(part) as RecordValue;
    if (part.type === "text" || part.type === "reasoning") copy.state = "done";
    if (typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool")) {
      const metadata = record(copy.toolMetadata) ? copy.toolMetadata : {};
      copy.toolMetadata = {
        ...metadata,
        agent: { ...(record(metadata.agent) ? metadata.agent : {}), historical: true },
      };
      if (part.type === "tool-update_plan") copy.output = cancelPlanOutput(copy.output);
      if (
        part.preliminary === true ||
        hasNonTerminalOutput(part.output) ||
        !["output-available", "output-error", "output-denied"].includes(String(part.state))
      ) {
        copy.state = "output-error";
        copy.errorText = "此调用在原会话中尚未完成；分支不会自动重放。";
        delete copy.output;
        delete copy.preliminary;
        delete copy.approval;
      }
    }
    return [copy];
  });
  // Provider response chains and run IDs belong to the original execution.
  return {
    version: content.version,
    parts,
    metadata: {
      ...(typeof sourceMetadata.startedAt === "string" &&
        typeof sourceMetadata.completedAt === "string" && {
          startedAt: sourceMetadata.startedAt,
          completedAt: sourceMetadata.completedAt,
        }),
      ...(typeof sourceMetadata.durationMs === "number" && { durationMs: sourceMetadata.durationMs }),
      fork: {
        conversationId: sourceId,
        messageId: input.messageId,
        ...(typeof turnId === "string" ? { turnId } : {}),
        ...(typeof providerId === "string" ? { providerId } : {}),
        ...(typeof model === "string" ? { model } : {}),
      },
    },
  };
}
