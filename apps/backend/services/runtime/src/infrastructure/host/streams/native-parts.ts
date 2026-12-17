import type { UIMessageChunk } from "ai";

import { sessionFileIdFromUrl, sessionFileUrl } from "../../../application/agent/context/file-parts.js";
import { RequestError } from "../../../application/errors.js";
import type { SessionFile } from "../../../application/session-file.js";
import { workspaceFilename } from "../../../application/workspace-paths.js";
import { uploadAsset } from "../../clients/storage.js";
import { getSessionFile, publishSessionFile } from "../../persistence/session-files.js";

type NativeFileChunk = Extract<UIMessageChunk, { type: "file" | "reasoning-file" }> & { filename?: string };
export interface NativePartDependencies {
  fetchDataUrl: typeof fetch;
  uploadAsset: typeof uploadAsset;
  publishSessionFile: typeof publishSessionFile;
  getSessionFile: typeof getSessionFile;
}

const nativePartDependencies: NativePartDependencies = {
  fetchDataUrl: fetch,
  uploadAsset,
  publishSessionFile,
  getSessionFile,
};

export interface NativeFilePublicationContext {
  modelRunOrdinal: number;
  index: number;
  attemptEpoch: string;
  runId: string;
  sessionId: string;
  signal: AbortSignal;
  stageWorkspaceFile?: (file: SessionFile, content: Uint8Array, signal: AbortSignal) => Promise<void>;
}

function nativeFileExtension(mediaType: string): string {
  return (
    {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/webp": "webp",
      "application/pdf": "pdf",
      "text/plain": "txt",
      "text/markdown": "md",
      "application/json": "json",
      "audio/mpeg": "mp3",
      "video/mp4": "mp4",
    }[mediaType] ?? "bin"
  );
}

export async function publishNativeFile(
  part: NativeFileChunk,
  context: NativeFilePublicationContext,
  dependencies: NativePartDependencies = nativePartDependencies,
): Promise<NativeFileChunk> {
  context.signal.throwIfAborted();
  const existingFileId = sessionFileIdFromUrl(part.url, context.sessionId);
  if (existingFileId) {
    await dependencies.getSessionFile(context.sessionId, existingFileId);
    return part;
  }

  context.signal.throwIfAborted();
  const dataPrefix = `data:${part.mediaType};base64,`;
  if (!part.url.startsWith(dataPrefix)) {
    throw new RequestError("model files must use SDK data URLs or an authorized session resource");
  }
  const response = await dependencies.fetchDataUrl(part.url, { signal: context.signal });
  if (!response.ok) throw new Error("model file data URL could not be decoded");
  const bytes = new Uint8Array(await response.arrayBuffer());
  context.signal.throwIfAborted();
  const ordinal = context.index + 1;
  const filename =
    (part.type === "file" && part.filename && workspaceFilename(part.filename)) ||
    `${part.type}-${ordinal}.${nativeFileExtension(part.mediaType)}`;
  const workspacePath = `/workspace/outputs/${context.runId}/${context.modelRunOrdinal}/${ordinal}/${filename}`;
  const idempotencyKey = `${context.runId}:model:${context.modelRunOrdinal}:native-file:${ordinal - 1}`;
  const asset = await dependencies.uploadAsset({
    filename,
    mediaType: part.mediaType,
    category: part.type === "reasoning-file" ? "reasoning-file" : "model-file",
    bytes,
    idempotencyKey,
    signal: context.signal,
  });
  context.signal.throwIfAborted();
  const file = await dependencies.publishSessionFile({
    sessionId: context.sessionId,
    title: filename,
    assetId: asset.assetId,
    revisionId: asset.revisionId,
    filename: asset.filename,
    mediaType: asset.mediaType,
    sizeBytes: asset.sizeBytes,
    sha256: asset.sha256,
    idempotencyKey,
    workspacePath,
    writerType: "agent",
    writerId: context.runId,
    sandboxAttempt: { runId: context.runId, attemptEpoch: context.attemptEpoch },
    checkedOut: false,
  });
  context.signal.throwIfAborted();
  await context.stageWorkspaceFile?.(file, bytes, context.signal);
  const url = sessionFileUrl(context.sessionId, file.id);
  return { ...part, url };
}
