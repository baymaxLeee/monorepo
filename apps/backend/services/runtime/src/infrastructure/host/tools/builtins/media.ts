import { createHash } from "node:crypto";

import {
  publishMediaBatch,
  createMediaToolManifests as createSharedMediaToolManifests,
  type GenerateImagesInput,
  type GenerateVideoInput,
  type GeneratedMediaOutput,
} from "@repo/agent-product";
import { downloadMedia } from "@repo/platform-client/media-download";
import type { ToolExecutionOptions } from "ai";

import { mediaToolContextSchema, type MediaToolContext } from "../../../../application/agent/tools/context.js";
import { workspaceFilename } from "../../../../application/workspace-paths.js";
import { runMedia, type GeneratedTaskFile } from "../../../clients/tools.js";
import { logger } from "../../../observability/logger.js";
import { RunSandbox } from "../../adapters/cloud-sandbox.js";

function durableOwnerRef(sessionId: string, toolCallId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([sessionId, toolCallId]))
    .digest("hex");
}

async function resolveReferences(
  paths: string[],
  options: ToolExecutionOptions<MediaToolContext>,
  accepts: (mediaType: string) => boolean,
) {
  const sandbox = options.experimental_sandbox;
  if (!(sandbox instanceof RunSandbox)) throw new Error("media references require the active Cloud run sandbox");
  const prefixes = ["image/", "video/", "audio/"].filter(accepts);
  return sandbox.resolveMediaReferences(paths, prefixes, options.abortSignal);
}

function publishGeneratedFiles(
  options: ToolExecutionOptions<MediaToolContext>,
  taskId: string,
  files: GeneratedTaskFile[],
) {
  const sandbox = options.experimental_sandbox;
  if (!(sandbox instanceof RunSandbox)) throw new Error("generated media requires the active Cloud run sandbox");
  return publishMediaBatch(
    files.map((file, index) => workspaceFilename(file.filename) ?? `generated-${index + 1}`),
    (filename, index) =>
      persistGeneratedMediaFile({
        sandbox,
        file: files[index],
        path: `/workspace/generated-media/${taskId}/${filename}`,
        toolCallId: options.toolCallId,
        artifactIndex: index,
        abortSignal: options.abortSignal,
      }),
    options.abortSignal,
  );
}

export async function persistGeneratedMediaFile(input: {
  sandbox: Pick<RunSandbox, "writeFile" | "save">;
  file: GeneratedTaskFile;
  path: string;
  toolCallId: string;
  artifactIndex: number;
  abortSignal?: AbortSignal;
}) {
  const bytes = await downloadMedia(input.file.url, input.abortSignal, async (content) => {
    await input.sandbox.writeFile({ path: input.path, content, abortSignal: input.abortSignal });
  });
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
): Promise<GeneratedMediaOutput> {
  const { context, toolCallId, abortSignal } = options;
  try {
    const ownerRef = durableOwnerRef(context.sessionId, toolCallId);
    const references = await resolveReferences(input.reference_paths, options, (mediaType) =>
      mediaType.startsWith("image/"),
    );
    const result = await runMedia(
      context.toolGrant,
      { ownerRef, tool: "generate_images", input },
      references,
      abortSignal,
    );
    return await publishGeneratedFiles(options, ownerRef, result.files);
  } catch (error) {
    if (abortSignal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    logger.error({ toolCallId, err: error }, "generate_images failed");
    throw error;
  }
}

async function generateVideo(
  input: GenerateVideoInput,
  options: ToolExecutionOptions<MediaToolContext>,
): Promise<GeneratedMediaOutput> {
  const { context, toolCallId, abortSignal } = options;
  try {
    const ownerRef = durableOwnerRef(context.sessionId, toolCallId);
    const references = await resolveReferences(input.reference_paths, options, (mediaType) =>
      ["image/", "video/", "audio/"].some((prefix) => mediaType.startsWith(prefix)),
    );
    const result = await runMedia(
      context.toolGrant,
      { ownerRef, tool: "generate_video", input },
      references,
      abortSignal,
    );
    return await publishGeneratedFiles(options, ownerRef, result.files);
  } catch (error) {
    if (abortSignal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    logger.error({ toolCallId, err: error }, "generate_video failed");
    throw error;
  }
}

export function createMediaToolManifests() {
  return createSharedMediaToolManifests({ generateImages, generateVideo }, { contextSchema: mediaToolContextSchema });
}
