import { tool, type FlexibleSchema, type ToolExecutionOptions } from "ai";
import { z } from "zod";

import { defineAgentTool, withToolExposure } from "../core/manifest.js";
import { publishedWorkspaceFileSchema } from "../publication/artifacts.js";

export const imageResolutionSchema = z.enum(["1K", "1.5K", "2K"]);
export const imageAspectRatioSchema = z.enum(["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"]);
export const videoResolutionSchema = z.enum(["480p", "720p", "1080p", "4k"]);
export const videoAspectRatioSchema = z.enum(["adaptive", "16:9", "4:3", "1:1", "3:4", "9:16", "21:9"]);

const imageReferenceFileIdsSchema = z
  .array(z.string().min(1).max(4096))
  .max(5)
  .describe("Image file handles from this conversation to use as generation or editing references.");

const videoReferenceFileIdsSchema = z
  .array(z.string().min(1).max(4096))
  .max(50)
  .describe(
    "Image, video, or audio file handles from this conversation to use as multimodal generation or editing references. Supported types and counts follow the configured video model capability.",
  );

export const generateImagesInputSchema = z.object({
  prompts: z
    .array(z.string().min(1).max(4_000))
    .min(1)
    .max(6)
    .describe("One complete visual prompt per requested image."),
  resolution: imageResolutionSchema.describe("Confirmed output resolution tier."),
  aspect_ratio: imageAspectRatioSchema.describe("Confirmed output aspect ratio."),
  reference_file_ids: imageReferenceFileIdsSchema,
});

export const generateVideoInputSchema = z.object({
  prompt: z.string().min(1).max(4_000).describe("Complete visual, motion, camera, lighting, and audio direction."),
  reference_file_ids: videoReferenceFileIdsSchema,
  duration_seconds: z.number().int().min(4).max(30).describe("Confirmed clip duration in seconds."),
  resolution: videoResolutionSchema.describe("Confirmed video resolution."),
  ratio: videoAspectRatioSchema.describe("Confirmed video aspect ratio, or adaptive for reference-guided generation."),
  filename: z.string().min(1).max(160).optional(),
});

export const generatedMediaFileSchema = publishedWorkspaceFileSchema.extend({
  size_bytes: z.number().int().nonnegative(),
  workspace_path: z.string().min(1).max(4096),
});

export const generatedImagesOutputSchema = z.object({
  kind: z.literal("image"),
  images: z.array(generatedMediaFileSchema).min(1),
  count: z.number().int().positive(),
  failed: z.number().int().nonnegative(),
});

export const generatedVideoOutputSchema = z.object({
  kind: z.literal("video"),
  file: generatedMediaFileSchema,
  prompt: z.string(),
  duration_seconds: z.number().int().nullable(),
});

export type GenerateImagesInput = z.infer<typeof generateImagesInputSchema>;
export type GenerateVideoInput = z.infer<typeof generateVideoInputSchema>;
export type GeneratedImagesOutput = z.infer<typeof generatedImagesOutputSchema>;
export type GeneratedVideoOutput = z.infer<typeof generatedVideoOutputSchema>;

export interface MediaToolPort<CONTEXT extends Record<string, unknown> = Record<string, unknown>> {
  generateImages(input: GenerateImagesInput, options: ToolExecutionOptions<CONTEXT>): Promise<GeneratedImagesOutput>;
  generateVideo(input: GenerateVideoInput, options: ToolExecutionOptions<CONTEXT>): Promise<GeneratedVideoOutput>;
}

/** One model-facing media contract shared by every host. Hosts provide only the
 * execution and persistence adapter behind this port. */
export function createMediaToolManifests<CONTEXT extends Record<string, unknown> = Record<string, unknown>>(
  port: MediaToolPort<CONTEXT>,
  options: { contextSchema?: FlexibleSchema<CONTEXT> } = {},
) {
  const imageManifest = defineAgentTool(
    "generate_images",
    tool<GenerateImagesInput, GeneratedImagesOutput, CONTEXT>({
      description:
        "Generate or edit images with the configured Seedream capability from complete prompts and optional conversation image references. This call can take several minutes and returns only after durable generation and file publication finish. The generated files are automatically presented to the user; do not call upload_artifacts or add Markdown image links for them.",
      inputSchema: generateImagesInputSchema,
      inputExamples: [
        {
          input: {
            prompts: ["A cinematic sunset over the ocean"],
            resolution: "2K",
            aspect_ratio: "16:9",
            reference_file_ids: [],
          },
        },
      ],
      strict: true,
      outputSchema: generatedImagesOutputSchema,
      ...(options.contextSchema ? { contextSchema: options.contextSchema } : {}),
      execute: (input, options) => port.generateImages(input, options),
    }),
    {
      capability: "media",
      effect: "add",
      trust: "closed",
      execution: "durable",
      uiKind: "image-gallery",
    },
    {
      summary:
        "Generate or edit images and wait for their durable files. Search aliases: 图片生成, 图像生成, 图片编辑.",
      prerequisites: [
        "Immediately before every call, use ask_user once to confirm resolution, aspect ratio, and image count. Then call this as the final work-producing tool; do not run it in parallel with other tools.",
      ],
      constraints: [
        "Wait for the terminal tool result before answering.",
        "Do not republish returned files with upload_artifacts.",
      ],
      parallelizable: false,
    },
  );

  const videoManifest = defineAgentTool(
    "generate_video",
    tool<GenerateVideoInput, GeneratedVideoOutput, CONTEXT>({
      description:
        "Generate or edit one video clip with Seedance 2.5 from a complete prompt and optional conversation image, video, and audio references. This call can take many minutes and returns only after the durable provider task completes and the video is published. The generated file is automatically presented to the user; do not call upload_artifacts or add a duplicate Markdown link for it.",
      inputSchema: generateVideoInputSchema,
      inputExamples: [
        {
          input: {
            prompt: "A slow aerial push over a misty mountain lake at sunrise",
            reference_file_ids: [],
            duration_seconds: 5,
            resolution: "1080p",
            ratio: "16:9",
          },
        },
      ],
      strict: true,
      outputSchema: generatedVideoOutputSchema,
      ...(options.contextSchema ? { contextSchema: options.contextSchema } : {}),
      execute: (input, options) => port.generateVideo(input, options),
    }),
    {
      capability: "media",
      effect: "add",
      trust: "closed",
      execution: "durable",
      uiKind: "video",
    },
    {
      summary: "Generate a video clip and wait for its durable file. Search aliases: 视频生成, 生成视频.",
      prerequisites: [
        "Immediately before every call, use ask_user once to confirm resolution, aspect ratio, and duration. Then call this as the final work-producing tool; do not run it in parallel with other tools.",
      ],
      constraints: [
        "Do not create a storyboard approval workflow. Wait for the terminal tool result before answering.",
        "Do not republish the returned file with upload_artifacts.",
      ],
      parallelizable: false,
    },
  );

  return [imageManifest, videoManifest].map((manifest) => withToolExposure(manifest, "deferred"));
}
