import { createHash } from "node:crypto";

import { UploadSessionState } from "@backend/inner-api/gen/storage/v1/storage";
import { generateImagesInputSchema, generateVideoInputSchema, webSearchInputSchema } from "@repo/runtime-core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { defineHandler } from "hono/handler";
import { z } from "zod";

import { webSearch } from "../../../application/agent/adapters/web-search.js";
import { runImageMediaTask, runVideoMediaTask } from "../../../application/agent/tasks/media-task.js";
import { MediaGenerationError, RequestError } from "../../../application/errors.js";
import { inferenceRequestMaxBytes } from "../../../application/inference/generated/inference.js";
import { inferenceResponse } from "../../../application/inference/policy.js";
import { resolveInferenceProvider } from "../../../application/inference/service.js";
import { workspaceFilename } from "../../../application/workspace-paths.js";
import { storageClient } from "../../../infrastructure/clients/storage.js";
import { cancelTaskByOwner } from "../../../infrastructure/clients/worker.js";
import { mediaCapabilitiesSchema, providerCapabilitySchema } from "../../../infrastructure/provider/capability.js";

export const localInferenceRoutes = new Hono();
const regularBodyLimit = bodyLimit({ maxSize: 2 * 1024 * 1024 });

const reasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const inferenceConfigSchema = z
  .object({ provider: providerCapabilitySchema, reasoningEffort: reasoningEffortSchema })
  .strict();
const inferenceStreamSchema = z
  .object({
    provider: providerCapabilitySchema,
    request: z.object({ reasoningEffort: reasoningEffortSchema }).passthrough(),
  })
  .strict();

localInferenceRoutes.post(
  "/config",
  regularBodyLimit,
  defineHandler({ json: inferenceConfigSchema })(async (c, { json }) => {
    c.header("Cache-Control", "no-store");
    return c.json((await resolveInferenceProvider(json.provider, json.reasoningEffort)).config);
  }),
);
localInferenceRoutes.post(
  "/stream",
  bodyLimit({ maxSize: inferenceRequestMaxBytes }),
  defineHandler({ json: inferenceStreamSchema })(async (c, { json }) => {
    const relay = await resolveInferenceProvider(json.provider, json.request.reasoningEffort);
    return inferenceResponse(relay, json.request, c.req.raw.signal);
  }),
);
localInferenceRoutes.post(
  "/web-search",
  regularBodyLimit,
  defineHandler({ json: webSearchInputSchema })(async (c, { json }) => {
    c.header("Cache-Control", "no-store");
    return c.json(await webSearch(json, { abortSignal: c.req.raw.signal }));
  }),
);

const localMediaReferenceSchema = z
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

const localMediaReferencePrepareSchema = z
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

const localMediaRequestSchema = z
  .object({
    media: mediaCapabilitiesSchema,
    request: z.discriminatedUnion("tool", [
      z.object({
        tool: z.literal("generate_images"),
        ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
        input: generateImagesInputSchema,
        references: z.array(localMediaReferenceSchema).max(10),
      }),
      z.object({
        tool: z.literal("generate_video"),
        ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
        input: generateVideoInputSchema,
        references: z.array(localMediaReferenceSchema).max(50),
      }),
    ]),
  })
  .strict();

const localMediaCancelRequestSchema = z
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

function localMediaFilename(prompt: string, extension: string): string {
  const slug =
    prompt
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "media";
  return `${slug}.${extension}`;
}

function localReferenceIntent(input: z.infer<typeof localMediaReferencePrepareSchema>) {
  return createHash("sha256")
    .update(JSON.stringify(["local-media-reference", input.ownerRef, input.index, input.path, input.sha256]))
    .digest("hex");
}

localInferenceRoutes.post(
  "/media/references",
  regularBodyLimit,
  defineHandler({ json: localMediaReferencePrepareSchema })(async (c, { json }) => {
    const upload = await storageClient().createUploadSession({
      intentId: localReferenceIntent(json),
      filename: json.filename,
      mediaType: json.mediaType,
      sizeBytes: json.sizeBytes,
    });
    c.header("Cache-Control", "no-store");
    return c.json({
      uploadId: upload.uploadSessionId,
      uploadUrl: upload.uploadUrl,
      completed: upload.state === UploadSessionState.UPLOAD_SESSION_STATE_COMPLETED,
    });
  }),
);

async function resolveLocalReferences(input: z.infer<typeof localMediaRequestSchema>["request"]) {
  const requested = [...new Set(input.input.reference_paths)];
  if (
    input.references.length !== requested.length ||
    input.references.some((reference, index) => reference.path !== requested[index])
  ) {
    throw new RequestError("Local media references do not match the requested workspace paths");
  }
  return Promise.all(
    input.references.map(async (reference, index) => {
      const upload = await storageClient().describeUploadSession({ uploadSessionId: reference.uploadId });
      const prepared = localMediaReferencePrepareSchema.parse({
        ownerRef: input.ownerRef,
        index,
        path: reference.path,
        filename: reference.filename,
        mediaType: reference.mediaType,
        sizeBytes: reference.sizeBytes,
        sha256: reference.sha256,
      });
      if (upload.intentId !== localReferenceIntent(prepared)) {
        throw new RequestError("Local media reference owner mismatch");
      }
      if (
        upload.filename !== reference.filename ||
        upload.mediaType !== reference.mediaType ||
        upload.sizeBytes !== reference.sizeBytes
      ) {
        throw new RequestError("Local media reference metadata mismatch");
      }
      if (upload.state !== UploadSessionState.UPLOAD_SESSION_STATE_COMPLETED || !upload.assetId || !upload.revisionId) {
        throw new RequestError("Local media reference upload is incomplete");
      }
      const revision = await storageClient().describeRevision({
        assetId: upload.assetId,
        revisionId: upload.revisionId,
      });
      if (revision.sha256 !== reference.sha256 || revision.sizeBytes !== reference.sizeBytes) {
        throw new RequestError("Local media reference content changed during upload");
      }
      if (input.tool === "generate_images" && !upload.mediaType.startsWith("image/")) {
        throw new RequestError("Image generation references must be images");
      }
      return { assetId: upload.assetId, revisionId: upload.revisionId, mediaType: upload.mediaType };
    }),
  );
}

localInferenceRoutes.post(
  "/media",
  regularBodyLimit,
  defineHandler({ json: localMediaRequestSchema })(async (c, { json }) => {
    const { media, request } = json;
    const references = await resolveLocalReferences(request);
    c.req.raw.signal.throwIfAborted();
    c.header("Cache-Control", "no-store");
    try {
      if (request.tool === "generate_images") {
        const { result } = await runImageMediaTask({
          ownerRef: request.ownerRef,
          media,
          request: request.input,
          references,
        });
        return c.json({
          kind: "image" as const,
          files: result.images,
          count: result.count,
          failed: result.failed,
        });
      }
      const filename =
        workspaceFilename(request.input.filename ?? localMediaFilename(request.input.prompt, "mp4")) ??
        "generated-video.mp4";
      const { result } = await runVideoMediaTask({
        ownerRef: request.ownerRef,
        media,
        request: request.input,
        references,
        filename,
      });
      return c.json({
        kind: "video" as const,
        files: [result.video],
        durationSeconds: result.durationSeconds,
      });
    } catch (error) {
      throw mediaGenerationError(error);
    }
  }),
);

localInferenceRoutes.post(
  "/media/cancel",
  regularBodyLimit,
  defineHandler({ json: localMediaCancelRequestSchema })(async (c, { json }) => {
    const task = await cancelTaskByOwner({
      type: json.tool === "generate_images" ? "image-generation" : "video-generation",
      ownerRef: json.ownerRef,
    });
    c.header("Cache-Control", "no-store");
    return c.json({ status: task.status });
  }),
);
