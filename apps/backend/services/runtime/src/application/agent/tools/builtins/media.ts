import { createHash } from "node:crypto";

import {
  createMediaToolManifests as createSharedMediaToolManifests,
  type GenerateImagesInput,
  type GenerateVideoInput,
  type GeneratedImagesOutput,
  type GeneratedVideoOutput,
} from "@repo/agent-runtime";
import type { ToolExecutionOptions } from "ai";

import { logger } from "../../../../infrastructure/observability/logger.js";
import { secureProviderFetch } from "../../../../infrastructure/provider/provider-url.js";
import { getSessionAttachment } from "../../../session-files.js";
import { workspaceFilename } from "../../../workspace-paths.js";
import { RunSandbox } from "../../adapters/cloud-sandbox.js";
import { runImageMediaTask, runVideoMediaTask, type GeneratedTaskFile } from "../../tasks/media-task.js";
import { mediaToolContextSchema, type MediaToolContext } from "../context.js";

function mediaFilename(prompt: string, extension: string): string {
  const slug =
    prompt
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "media";
  return `${slug}.${extension}`;
}

function durableOwnerRef(sessionId: string, toolCallId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([sessionId, toolCallId]))
    .digest("hex");
}

async function resolveReferences(
  fileIds: string[],
  context: MediaToolContext,
  accepts: (mediaType: string) => boolean,
) {
  return Promise.all(
    [...new Set(fileIds)].map(async (fileId) => {
      const file = await getSessionAttachment(context.sessionId, fileId);
      if (!accepts(file.mime_type))
        throw new Error(`session file ${fileId} has unsupported media type ${file.mime_type}`);
      return { assetId: file.asset_id, revisionId: file.revision_id, mediaType: file.mime_type };
    }),
  );
}

async function publishGeneratedFile(input: {
  options: ToolExecutionOptions<MediaToolContext>;
  taskId: string;
  index: number;
  file: GeneratedTaskFile;
}) {
  const filename = workspaceFilename(input.file.filename) ?? `generated-${input.index + 1}`;
  const sandbox = input.options.experimental_sandbox;
  if (!(sandbox instanceof RunSandbox)) throw new Error("generated media requires the active Cloud run sandbox");
  const path = `/workspace/generated-media/${input.taskId}/${filename}`;
  return persistGeneratedMediaFile({
    sandbox,
    file: input.file,
    path,
    toolCallId: input.options.toolCallId,
    artifactIndex: input.index,
    abortSignal: input.options.abortSignal,
  });
}

export async function persistGeneratedMediaFile(input: {
  sandbox: Pick<RunSandbox, "writeFile" | "save">;
  file: GeneratedTaskFile;
  path: string;
  toolCallId: string;
  artifactIndex: number;
  abortSignal?: AbortSignal;
  download?: typeof secureProviderFetch;
}) {
  const response = await (input.download ?? secureProviderFetch)(input.file.url, {
    redirect: "error",
    signal: input.abortSignal,
  });
  if (!response.ok || !response.body) throw new Error(`generated media download failed: ${response.status}`);
  let bytes = 0;
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > 512 * 1024 * 1024) throw new Error("generated media exceeds the 512 MiB limit");
        controller.enqueue(chunk);
      },
    }),
  );
  await input.sandbox.writeFile({ path: input.path, content: bounded, abortSignal: input.abortSignal });
  const published = await input.sandbox.save(
    input.path,
    { toolCallId: input.toolCallId, artifactIndex: input.artifactIndex },
    input.abortSignal,
  );
  return {
    ...published,
    size_bytes: bytes,
  };
}

async function generateImages(
  input: GenerateImagesInput,
  options: ToolExecutionOptions<MediaToolContext>,
): Promise<GeneratedImagesOutput> {
  const { context, toolCallId, abortSignal } = options;
  try {
    const ownerRef = durableOwnerRef(context.sessionId, toolCallId);
    const references = await resolveReferences(input.reference_file_ids, context, (mediaType) =>
      mediaType.startsWith("image/"),
    );
    const { task, result } = await runImageMediaTask({
      ownerRef,
      media: context.media,
      request: input,
      references,
      sessionId: context.sessionId,
      signal: abortSignal,
    });
    const images = await Promise.all(
      result.images.map((file, index) => publishGeneratedFile({ options, taskId: task.id, index, file })),
    );
    return { kind: "image", images, count: result.count, failed: result.failed };
  } catch (error) {
    if (abortSignal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    logger.error({ toolCallId, err: error }, "generate_images failed");
    throw error;
  }
}

async function generateVideo(
  input: GenerateVideoInput,
  options: ToolExecutionOptions<MediaToolContext>,
): Promise<GeneratedVideoOutput> {
  const { context, toolCallId, abortSignal } = options;
  try {
    const ownerRef = durableOwnerRef(context.sessionId, toolCallId);
    const references = await resolveReferences(input.reference_file_ids, context, (mediaType) =>
      ["image/", "video/", "audio/"].some((prefix) => mediaType.startsWith(prefix)),
    );
    const filename = workspaceFilename(input.filename ?? mediaFilename(input.prompt, "mp4")) ?? "generated-video.mp4";
    const { task, result } = await runVideoMediaTask({
      ownerRef,
      media: context.media,
      request: input,
      references,
      filename,
      sessionId: context.sessionId,
      signal: abortSignal,
    });
    const file = await publishGeneratedFile({ options, taskId: task.id, index: 0, file: result.video });
    return { kind: "video", file, prompt: input.prompt, duration_seconds: result.durationSeconds };
  } catch (error) {
    if (abortSignal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    logger.error({ toolCallId, err: error }, "generate_video failed");
    throw error;
  }
}

export function createMediaToolManifests() {
  return createSharedMediaToolManifests({ generateImages, generateVideo }, { contextSchema: mediaToolContextSchema });
}
