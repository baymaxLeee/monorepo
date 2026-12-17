import { createHash } from "node:crypto";

import { generateImagesInputSchema, generateVideoInputSchema } from "@repo/platform-client/contracts";
import { z } from "zod";

import type { Actor, MediaCapabilities } from "./capability.js";
import { MediaGenerationError, RequestError } from "./errors.js";
import { runImageMediaTask, runVideoMediaTask } from "./media-task.js";
import type { MediaTasks } from "./tasks/service.js";

type Scope = { callerService: string; actor: Actor };
interface ReferenceMetadata {
  filename: string;
  mediaType: string;
  sizeBytes: number;
}
export interface ReferenceStorage {
  createUploadSession(
    input: ReferenceMetadata & { intentId: string },
  ): Promise<{ uploadSessionId: string; uploadUrl: string; completed: boolean }>;
  describeUploadSession(input: {
    uploadSessionId: string;
  }): Promise<ReferenceMetadata & { intentId: string; assetId?: string; revisionId?: string; completed: boolean }>;
  describeRevision(input: { assetId: string; revisionId: string }): Promise<{ sha256: string; sizeBytes: number }>;
}

function scopedOwner(scope: Scope, owner: string) {
  return createHash("sha256")
    .update(JSON.stringify([scope.callerService, scope.actor, owner]))
    .digest("hex");
}
const uploadedSchema = z
  .object({
    path: z.string().min(1).max(4_096),
    uploadId: z.uuid(),
    filename: z.string().min(1).max(1_024),
    mediaType: z.string().regex(/^(?:image|video|audio)\/[\w.+-]+$/),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(10 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const referenceSchema = z
  .object({
    ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
    index: z.number().int().min(0).max(49),
    path: z.string().min(1).max(4_096),
    filename: z.string().min(1).max(1_024),
    mediaType: z.string().regex(/^(?:image|video|audio)\/[\w.+-]+$/),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(10 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const generationSchema = z.discriminatedUnion("tool", [
  z.object({
    tool: z.literal("generate_images"),
    ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
    input: generateImagesInputSchema,
    references: z.array(uploadedSchema).max(10),
  }),
  z.object({
    tool: z.literal("generate_video"),
    ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
    input: generateVideoInputSchema,
    references: z.array(uploadedSchema).max(50),
  }),
]);

export const cancelSchema = z
  .object({
    tool: z.enum(["generate_images", "generate_video"]),
    ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

function mediaGenerationError(error: unknown): MediaGenerationError {
  const detail = error instanceof Error ? error.message : "";
  const message = /requires configured model/i.test(detail)
    ? "未配置受支持的媒体模型"
    : /cancelled/i.test(detail)
      ? "媒体生成已取消"
      : /endpoint|unavailable|temporarily|closed/i.test(detail)
        ? "媒体模型端点暂时不可用，请检查模型配置或稍后重试"
        : "媒体生成失败，请检查模型配置或稍后重试";
  return new MediaGenerationError(message, error);
}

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

function referenceIntent(input: z.infer<typeof referenceSchema>) {
  return createHash("sha256")
    .update(JSON.stringify(["generation-reference", input.ownerRef, input.index, input.path, input.sha256]))
    .digest("hex");
}

export function createGenerations(
  storage: ReferenceStorage,
  tasks: MediaTasks,
  availableMedia: (actor: Actor) => Promise<MediaCapabilities>,
) {
  async function prepare(scope: Scope, json: z.infer<typeof referenceSchema>) {
    const upload = await storage.createUploadSession({
      intentId: referenceIntent({ ...json, ownerRef: scopedOwner(scope, json.ownerRef) }),
      filename: json.filename,
      mediaType: json.mediaType,
      sizeBytes: json.sizeBytes,
    });

    return {
      uploadId: upload.uploadSessionId,
      uploadUrl: upload.uploadUrl,
      completed: upload.completed,
    };
  }
  async function resolveReferences(input: z.infer<typeof generationSchema>) {
    const requested = [...new Set(input.input.reference_paths)];
    if (
      input.references.length !== requested.length ||
      input.references.some((reference, index) => reference.path !== requested[index])
    ) {
      throw new RequestError("Media references do not match the requested workspace paths");
    }
    return Promise.all(
      input.references.map(async (reference, index) => {
        const upload = await storage.describeUploadSession({ uploadSessionId: reference.uploadId });
        const prepared = referenceSchema.parse({
          ownerRef: input.ownerRef,
          index,
          path: reference.path,
          filename: reference.filename,
          mediaType: reference.mediaType,
          sizeBytes: reference.sizeBytes,
          sha256: reference.sha256,
        });
        if (upload.intentId !== referenceIntent(prepared)) {
          throw new RequestError("Media reference owner mismatch");
        }
        if (
          upload.filename !== reference.filename ||
          upload.mediaType !== reference.mediaType ||
          upload.sizeBytes !== reference.sizeBytes
        ) {
          throw new RequestError("Media reference metadata mismatch");
        }
        if (!upload.completed || !upload.assetId || !upload.revisionId) {
          throw new RequestError("Media reference upload is incomplete");
        }
        const revision = await storage.describeRevision({
          assetId: upload.assetId,
          revisionId: upload.revisionId,
        });
        if (revision.sha256 !== reference.sha256 || revision.sizeBytes !== reference.sizeBytes) {
          throw new RequestError("Media reference content changed during upload");
        }
        if (input.tool === "generate_images" && !upload.mediaType.startsWith("image/")) {
          throw new RequestError("Image generation references must be images");
        }
        return { assetId: upload.assetId, revisionId: upload.revisionId, mediaType: upload.mediaType };
      }),
    );
  }

  async function generate(scope: Scope, json: z.infer<typeof generationSchema>, signal: AbortSignal) {
    const request = { ...json, ownerRef: scopedOwner(scope, json.ownerRef) };
    const media = await availableMedia(scope.actor);
    const references = await resolveReferences(request);
    signal.throwIfAborted();

    try {
      if (request.tool === "generate_images") {
        const { result } = await runImageMediaTask(tasks, {
          ownerRef: request.ownerRef,
          media,
          signal,
          request: request.input,
          references,
        });
        return {
          kind: "image" as const,
          files: result.images,
          count: result.count,
          failed: result.failed,
        };
      }
      const filename = request.input.filename ?? mediaFilename(request.input.prompt, "mp4");
      const { result } = await runVideoMediaTask(tasks, {
        ownerRef: request.ownerRef,
        media,
        signal,
        request: request.input,
        references,
        filename,
      });
      return {
        kind: "video" as const,
        files: [result.video],
        durationSeconds: result.durationSeconds,
      };
    } catch (error) {
      throw mediaGenerationError(error);
    }
  }
  async function cancel(scope: Scope, json: z.infer<typeof cancelSchema>) {
    const task = await tasks.cancelTaskByOwner(
      "tools",
      scopedOwner(scope, json.ownerRef),
      json.tool === "generate_images" ? "image-generation" : "video-generation",
    );

    return { status: task.status };
  }
  return { prepare, generate, cancel };
}
export type Generations = ReturnType<typeof createGenerations>;
