import type { ToolSet } from "@ai-sdk/provider-utils";
import { fileDataChunks, toAgentUIMessageStream } from "@repo/agent-runtime";
import {
  type TextStreamPart,
  type UIMessage,
  type UIMessageChunk,
  type Experimental_SteeringMessageUIPart,
  type UIMessageStreamOnEndCallback,
} from "ai";

import { uploadAsset } from "../../../infrastructure/clients/storage.js";
import { RequestError } from "../../errors.js";
import { getSessionFile, publishSessionFile, type SessionFile } from "../../session-files.js";
import { workspaceFilename } from "../../workspace-paths.js";
import { sessionFileIdFromUrl, sessionFileUrl } from "../context/file-parts.js";

type AnyUIMessage = UIMessage<unknown, any, any>;
type AgentStreamEndEvent = Parameters<UIMessageStreamOnEndCallback<AnyUIMessage>>[0];

type NativeFileChunk = Extract<UIMessageChunk, { type: "file" | "reasoning-file" }>;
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
  attemptEpoch: string;
  runId: string;
  sessionId: string;
  signal: AbortSignal;
  stageWorkspaceFile?: (file: SessionFile, content: Uint8Array, signal: AbortSignal) => Promise<void>;
}

function assertWireSafeChunk(chunk: UIMessageChunk): void {
  try {
    structuredClone(chunk);
    JSON.stringify(chunk);
  } catch (cause) {
    throw new TypeError(`UI message chunk ${chunk.type} is not wire-safe`, { cause });
  }
}

/**
 * Keep the AI SDK as the only model-stream reducer while replacing ephemeral
 * model file data URLs with stable, session-authorized resources. The
 * returned completion promise is also the failure channel used by the outer
 * SDK stream owner, so an upstream or publication error cannot leave execute()
 * waiting forever or emit a successful finish.
 */
export function createPublishedAgentPartStream<TOOLS extends ToolSet>(input: {
  steeringParts?: ReadonlyMap<string, Experimental_SteeringMessageUIPart["parts"]>;
  modelStream: ReadableStream<TextStreamPart<TOOLS>>;
  tools: TOOLS;
  originalMessages: AnyUIMessage[];
  assistantMessageId: string;
  publicationContext: NativeFilePublicationContext;
  onError: (error: unknown) => string;
  dependencies?: NativePartDependencies;
}): { stream: ReadableStream<UIMessageChunk>; end: Promise<AgentStreamEndEvent> } {
  const dependencies = input.dependencies ?? nativePartDependencies;
  let endEvent: AgentStreamEndEvent | undefined;
  let resolveEnd!: (event: AgentStreamEndEvent) => void;
  let rejectEnd!: (error: unknown) => void;
  let endSettled = false;
  const end = new Promise<AgentStreamEndEvent>((resolve, reject) => {
    resolveEnd = resolve;
    rejectEnd = reject;
  });
  const settleEnd = (event: AgentStreamEndEvent) => {
    if (endSettled) return;
    endSettled = true;
    resolveEnd(event);
  };
  const failEnd = (error: unknown) => {
    if (endSettled) return;
    endSettled = true;
    rejectEnd(error);
  };

  const sdkStream = toAgentUIMessageStream<TOOLS, AnyUIMessage>({
    stream: input.modelStream,
    tools: input.tools,
    originalMessages: input.originalMessages,
    generateMessageId: () => input.assistantMessageId,
    sendStart: false,
    // Let the SDK observe the finish reason, then suppress its envelope below.
    sendFinish: true,
    onError: input.onError,
    onEnd: (event) => {
      endEvent = event;
    },
  });
  const reader = sdkStream.getReader();
  let closed = false;
  let fileIndex = 0;
  const projectedFileIds = new Set(
    input.originalMessages
      .filter((message) => message.role === "assistant" && message.id === input.assistantMessageId)
      .flatMap((message) => message.parts)
      .flatMap((part) => (part.type === "data-file" ? [part.id] : [])),
  );

  const stream = new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      if (closed) return;
      try {
        const enqueue = (chunk: UIMessageChunk) => {
          assertWireSafeChunk(chunk);
          controller.enqueue(chunk);
        };
        while (true) {
          const next = await reader.read();
          if (!next.done) {
            const chunk = next.value;
            if (chunk.type === "finish") continue;
            if (chunk.type === "steering-message") {
              enqueue({ ...chunk, parts: input.steeringParts?.get(chunk.id) ?? chunk.parts });
            } else if (chunk.type === "file" || chunk.type === "reasoning-file") {
              const [published] = await publishNativeFileParts(
                [chunk],
                input.publicationContext,
                dependencies,
                fileIndex++,
              );
              enqueue(published);
            } else {
              enqueue(chunk);
              for (const file of fileDataChunks(chunk)) {
                if (file.type !== "data-file" || projectedFileIds.has(file.id)) continue;
                projectedFileIds.add(file.id);
                enqueue(file);
              }
            }
            return;
          }

          closed = true;
          reader.releaseLock();
          if (!endEvent) throw new Error("AI SDK stream ended without an onEnd event");
          settleEnd(endEvent);
          controller.close();
          return;
        }
      } catch (error) {
        closed = true;
        failEnd(error);
        // Publication can fail before the provider finishes. Release its reader
        // rather than leaving the upstream stream locked and producing bytes.
        try {
          await reader.cancel(error);
        } catch {
          // Keep the original provider/publication failure.
        } finally {
          reader.releaseLock();
        }
        // execute() owns the single public error chunk; closing here avoids a
        // second error from writer.merge while still making persistence fail.
        try {
          controller.close();
        } catch {
          // The consumer may already have cancelled the stream.
        }
      }
    },
    async cancel(reason) {
      if (closed) return;
      closed = true;
      try {
        await reader.cancel(reason);
        reader.releaseLock();
        if (!endEvent) throw new Error("AI SDK stream cancellation did not produce an onEnd event");
        settleEnd(endEvent);
      } catch (error) {
        failEnd(error);
        throw error;
      }
    },
  });

  return { stream, end };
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

export async function publishNativeFileParts(
  parts: AnyUIMessage["parts"],
  context: NativeFilePublicationContext,
  dependencies: NativePartDependencies = nativePartDependencies,
  firstFileIndex = 0,
): Promise<NativeFileChunk[]> {
  const published: NativeFileChunk[] = [];
  for (const [index, part] of parts.entries()) {
    if (part.type !== "file" && part.type !== "reasoning-file") continue;
    const existingFileId = sessionFileIdFromUrl(part.url, context.sessionId);
    if (existingFileId) {
      await dependencies.getSessionFile(context.sessionId, existingFileId);
      published.push(part);
      continue;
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
    const ordinal = firstFileIndex + index + 1;
    const filename =
      (part.type === "file" && part.filename && workspaceFilename(part.filename)) ||
      `${part.type}-${ordinal}.${nativeFileExtension(part.mediaType)}`;
    const workspacePath = `/workspace/outputs/${context.runId}/${ordinal}/${filename}`;
    const idempotencyKey = `${context.runId}:native-file:${ordinal - 1}`;
    const asset = await dependencies.uploadAsset({
      filename,
      mediaType: part.mediaType,
      category: part.type === "reasoning-file" ? "reasoning-file" : "model-file",
      bytes,
      idempotencyKey,
      signal: context.signal,
    });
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
    await context.stageWorkspaceFile?.(file, bytes, context.signal);
    const url = sessionFileUrl(context.sessionId, file.id);
    published.push({ ...part, url });
  }
  return published;
}
