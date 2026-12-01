import { createHash } from "node:crypto";

import { generateImagesInputSchema, generateVideoInputSchema, webSearchInputSchema } from "@repo/agent-runtime";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import { webSearch } from "../../../application/agent/adapters/web-search.js";
import { runImageMediaTask, runVideoMediaTask } from "../../../application/agent/tasks/media-task.js";
import { MediaGenerationError, RequestError } from "../../../application/errors.js";
import { inferenceResponse } from "../../../application/inference/policy.js";
import { resolveInferenceProvider } from "../../../application/inference/service.js";
import { workspaceFilename } from "../../../application/workspace-paths.js";
import { storageClient, uploadAsset } from "../../../infrastructure/clients/storage.js";
import { cancelTaskByOwner } from "../../../infrastructure/clients/worker.js";
import { mediaCapabilitiesSchema, providerCapabilitySchema } from "../../../infrastructure/provider/capability.js";

export const localInferenceRoutes = new Hono();
const regularBodyLimit = bodyLimit({ maxSize: 2 * 1024 * 1024 });
const mediaBodyLimit = bodyLimit({ maxSize: 88 * 1024 * 1024 });
localInferenceRoutes.use("*", (c, next) =>
  c.req.path.endsWith("/media") ? mediaBodyLimit(c, next) : regularBodyLimit(c, next),
);
localInferenceRoutes.post("/config", async (c) => {
  const parsed = z
    .object({
      provider: providerCapabilitySchema,
      reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
    })
    .strict()
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new RequestError("Invalid inference capability");
  c.header("Cache-Control", "no-store");
  return c.json((await resolveInferenceProvider(parsed.data.provider, parsed.data.reasoningEffort)).config);
});
localInferenceRoutes.post("/stream", async (c) => {
  let input: { provider?: unknown; request?: unknown };
  try {
    input = await c.req.json();
  } catch {
    throw new RequestError("Invalid JSON");
  }
  const provider = providerCapabilitySchema.safeParse(input.provider);
  if (!provider.success) throw new RequestError("Invalid inference capability");
  const request = input.request;
  if (!request || typeof request !== "object" || !("reasoningEffort" in request)) {
    throw new RequestError("Invalid local inference request");
  }
  const relay = await resolveInferenceProvider(
    provider.data,
    (request as { reasoningEffort: Parameters<typeof resolveInferenceProvider>[1] }).reasoningEffort,
  );
  return inferenceResponse(relay, request, c.req.raw.signal);
});
localInferenceRoutes.post("/web-search", async (c) => {
  const input = webSearchInputSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) throw new RequestError("Invalid web search request");
  c.header("Cache-Control", "no-store");
  return c.json(await webSearch(input.data, { abortSignal: c.req.raw.signal }));
});

const localMediaReferenceSchema = z
  .object({
    fileId: z.string().min(1).max(4_096),
    filename: z.string().min(1).max(1_024),
    mediaType: z.string().regex(/^(?:image|video|audio)\/[\w.+-]+$/),
    bytesBase64: z
      .string()
      .max(14_100_000)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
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
        references: z.array(localMediaReferenceSchema).max(5),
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

async function delivery(file: {
  assetId: string;
  revisionId: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
}) {
  const capability = await storageClient().mintDelivery({ assetId: file.assetId, revisionId: file.revisionId });
  return {
    filename: file.filename,
    mediaType: file.mediaType,
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
    url: capability.url,
    expiresAt: capability.expires_at,
  };
}

async function publishLocalReferences(input: z.infer<typeof localMediaRequestSchema>["request"], signal: AbortSignal) {
  const requested = [...new Set(input.input.reference_file_ids)];
  if (
    input.references.length !== requested.length ||
    input.references.some((reference, index) => reference.fileId !== requested[index])
  ) {
    throw new RequestError("Local media references do not match the requested file handles");
  }
  if (
    input.tool === "generate_images" &&
    input.references.some((reference) => !reference.mediaType.startsWith("image/"))
  ) {
    throw new RequestError("Image generation references must be images");
  }
  let totalBytes = 0;
  const decoded = input.references.map((reference) => {
    const bytes = Buffer.from(reference.bytesBase64, "base64");
    totalBytes += bytes.byteLength;
    if (
      bytes.byteLength > 10 * 1024 * 1024 ||
      totalBytes > 64 * 1024 * 1024 ||
      bytes.toString("base64") !== reference.bytesBase64
    ) {
      throw new RequestError("Invalid local media reference bytes");
    }
    return { reference, bytes };
  });
  return Promise.all(
    decoded.map(async ({ reference, bytes }, index) => {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const uploaded = await uploadAsset({
        filename: reference.filename,
        mediaType: reference.mediaType,
        category: "runtime-local-media-reference",
        bytes,
        idempotencyKey: `${input.ownerRef}:reference:${index}:${sha256}`,
        signal,
      });
      return { assetId: uploaded.assetId, revisionId: uploaded.revisionId, mediaType: uploaded.mediaType };
    }),
  );
}

localInferenceRoutes.post("/media", async (c) => {
  const parsed = localMediaRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new RequestError("Invalid local media generation capability");
  const { media, request } = parsed.data;
  const references = await publishLocalReferences(request, c.req.raw.signal);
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
        files: await Promise.all(result.images.map(delivery)),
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
      files: [await delivery(result.video)],
      durationSeconds: result.durationSeconds,
    });
  } catch (error) {
    throw mediaGenerationError(error);
  }
});

localInferenceRoutes.post("/media/cancel", async (c) => {
  const request = localMediaCancelRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!request.success) throw new RequestError("Invalid local media cancellation request");
  const task = await cancelTaskByOwner({
    type: request.data.tool === "generate_images" ? "image-generation" : "video-generation",
    ownerRef: request.data.ownerRef,
  });
  c.header("Cache-Control", "no-store");
  return c.json({ status: task.status });
});
