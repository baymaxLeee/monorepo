import { InnerApiError } from "@backend/inner-api/client";
import { escapeXmlText } from "@repo/runtime-core";
import {
  isFileUIPart,
  isReasoningFileUIPart,
  type UIMessage,
  type FileUIPart,
  type ReasoningFileUIPart,
  type Experimental_SteeringMessageUIPart,
} from "ai";

import {
  sessionFileIdFromUrl,
  documentIdFromFilePart,
  isImageMediaType,
} from "../../../application/agent/context/file-parts.js";
import { RequestError } from "../../../application/errors.js";
import type { SessionFile } from "../../../application/session-file.js";
import { storageClient } from "../../clients/storage.js";
import { getSessionFile, getSessionAttachment } from "../../persistence/session-files.js";

type AnyUIMessage = UIMessage<unknown, any, any>;

async function getSessionFileSource(
  context: { sessionId: string; signal: AbortSignal },
  file: SessionFile,
  maxDim?: number,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const stream = await storageClient().content({
    assetId: file.asset_id,
    revisionId: file.revision_id,
    maxDim,
    signal: context.signal,
  });
  return {
    bytes: new Uint8Array(await new Response(stream).arrayBuffer()),
    mimeType: maxDim ? "image/jpeg" : file.mime_type,
  };
}

function workspaceFileReference(file: SessionFile) {
  const reference = { path: file.workspace_path, filename: file.filename, mediaType: file.mime_type };
  return {
    type: "text" as const,
    text: `<file_reference>${escapeXmlText(JSON.stringify(reference))}</file_reference>`,
  };
}

/** Stable resource references stay in the journal. Only the model projection reads bytes. */
export async function transformFilePartsForModel(
  messages: AnyUIMessage[],
  context: {
    sessionId: string;
    supportsImageInput: boolean;
    signal: AbortSignal;
  },
  readFileSource = getSessionFileSource,
  resolveFile = getSessionFile,
  resolveAttachment = getSessionAttachment,
): Promise<AnyUIMessage[]> {
  const sources = new Map<string, Promise<{ bytes: Uint8Array; mimeType: string }>>();
  async function projectFile<P extends FileUIPart | ReasoningFileUIPart>(part: P, role: UIMessage["role"]) {
    if (isFileUIPart(part) && part.providerReference != null) {
      if (role === "user") {
        throw new RequestError("user file attachments cannot include a provider reference");
      }
      return [part];
    }
    const documentId = documentIdFromFilePart(part);
    const fileId = sessionFileIdFromUrl(part.url, context.sessionId);
    context.signal.throwIfAborted();
    if (documentId) {
      throw new RequestError("business document references must be projected by the upper host");
    }
    if (!fileId) throw new RequestError("model file is missing its authorized resource reference");
    const file = await (role === "user" ? resolveAttachment : resolveFile)(context.sessionId, fileId);
    const mediaType = file.mime_type;
    if (role === "user" && (!isImageMediaType(mediaType) || !context.supportsImageInput)) {
      return [workspaceFileReference(file)];
    }
    context.signal.throwIfAborted();
    const maxDim = isImageMediaType(mediaType) ? 1536 : undefined;
    const sourceKey = `file:${fileId}:${maxDim ?? "original"}`;
    // Coalesce repeated references inside one projection without retaining bytes across runs.
    let source = sources.get(sourceKey);
    if (!source) {
      source = readFileSource(context, file, maxDim);
      sources.set(sourceKey, source);
    }
    try {
      const { bytes, mimeType: resolvedMimeType } = await source;
      context.signal.throwIfAborted();
      const projected = {
        ...part,
        mediaType: resolvedMimeType,
        url: `data:${resolvedMimeType};base64,${Buffer.from(bytes).toString("base64")}`,
      };
      return role === "user" ? [workspaceFileReference(file), projected] : [projected];
    } catch (error) {
      context.signal.throwIfAborted();
      if (role === "user" && maxDim && error instanceof InnerApiError && error.code === 3) {
        return [workspaceFileReference(file)];
      }
      throw error;
    }
  }
  const projectUserParts = async (parts: Experimental_SteeringMessageUIPart["parts"]) =>
    (await Promise.all(parts.map((part) => (part.type === "file" ? projectFile(part, "user") : [part])))).flat();
  return Promise.all(
    messages.map(async (message) => ({
      ...message,
      parts: (
        await Promise.all(
          message.parts.map(async (part) => {
            if (part.type === "steering-message") return [{ ...part, parts: await projectUserParts(part.parts) }];
            if (isFileUIPart(part) || isReasoningFileUIPart(part)) return projectFile(part, message.role);
            return [part];
          }),
        )
      ).flat(),
    })),
  );
}
