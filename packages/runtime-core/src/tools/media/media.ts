import { tool, type FlexibleSchema, type ToolExecutionOptions } from "ai";
import { z } from "zod";

import { publishedWorkspaceFileSchema } from "../../protocol/generated/chat-ui.js";
import { defineAgentTool, withToolExposure } from "../core/manifest.js";
import { shouldRethrowToolError, toolPartial, type ToolEmission } from "../core/outcome.js";

export const imageResolutionSchema = z.enum(["1K", "1.5K", "2K"]);
export const imageAspectRatioSchema = z.enum(["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"]);
export const videoResolutionSchema = z.enum(["480p", "720p", "1080p", "4k"]);
export const videoAspectRatioSchema = z.enum(["adaptive", "16:9", "4:3", "1:1", "3:4", "9:16", "21:9"]);

const imageReferencePathsSchema = z
  .array(z.string().min(1).max(4096))
  .max(10)
  .describe(
    "Every user-designated image workspace path, in the user's intended order. Use the exact workspace_path returned by generated files or the path shown for an uploaded file.",
  );

const videoReferencePathsSchema = z
  .array(z.string().min(1).max(4096))
  .max(50)
  .describe(
    "Every user-designated image, video, or audio workspace path, preserving order within each media type. Use the exact workspace_path returned by generated files or the path shown for an uploaded file; the prompt should refer to same-type items as 图片1/视频1/音频1, etc.",
  );

export const generateImagesInputSchema = z.object({
  prompts: z
    .array(z.string().min(1).max(4_000))
    .min(1)
    .max(6)
    .describe("One complete visual prompt per requested image."),
  resolution: imageResolutionSchema.describe("Confirmed output resolution tier."),
  aspect_ratio: imageAspectRatioSchema.describe("Confirmed output aspect ratio."),
  reference_paths: imageReferencePathsSchema,
});

export const generateVideoInputSchema = z.object({
  prompt: z.string().min(1).max(4_000).describe("Complete visual, motion, camera, lighting, and audio direction."),
  reference_paths: videoReferencePathsSchema,
  duration_seconds: z.number().int().min(4).max(30).describe("Confirmed clip duration in seconds."),
  resolution: videoResolutionSchema.describe("Confirmed video resolution."),
  ratio: videoAspectRatioSchema.describe("Confirmed video aspect ratio, or adaptive for reference-guided generation."),
  generate_audio: z.boolean().describe("Whether the generated video must contain synchronized audio."),
  filename: z.string().min(1).max(160).optional(),
});

export const generatedMediaFileSchema = publishedWorkspaceFileSchema.extend({
  size_bytes: z.number().int().nonnegative(),
});

export const generatedMediaOutputSchema = z.object({
  files: z.array(generatedMediaFileSchema).min(1),
});

export type GenerateImagesInput = z.infer<typeof generateImagesInputSchema>;
export type GenerateVideoInput = z.infer<typeof generateVideoInputSchema>;
export type GeneratedMediaOutput = z.infer<typeof generatedMediaOutputSchema>;

// Reserve names in prompt order, before concurrent downloads can overwrite a
// sibling. Hosts supply validated basenames. A failed download cannot end the
// Call while other writes are still running.
export async function publishMediaBatch(
  filenames: readonly string[],
  publish: (filename: string, index: number) => Promise<GeneratedMediaOutput["files"][number]>,
  signal?: AbortSignal,
): Promise<GeneratedMediaOutput> {
  signal?.throwIfAborted();
  const used = new Set<string>();
  const names = filenames.map((original) => {
    const dot = original.lastIndexOf(".");
    const stem = dot > 0 ? original.slice(0, dot) : original;
    const extension = dot > 0 ? original.slice(dot) : "";
    let name = original;
    let suffix = 1;
    while (used.has(name.normalize("NFC").toLowerCase())) name = `${stem}-${++suffix}${extension}`;
    used.add(name.normalize("NFC").toLowerCase());
    return name;
  });
  const results = await Promise.allSettled(names.map(async (name, index) => publish(name, index)));
  signal?.throwIfAborted();
  const files: GeneratedMediaOutput["files"] = [];
  for (const result of results) {
    if (result.status === "fulfilled") files.push(result.value);
    else if (shouldRethrowToolError(result.reason, signal)) throw result.reason;
  }
  if (!files.length)
    throw results.find((result) => result.status === "rejected")?.reason ?? new Error("No media was published");
  return { files };
}

export interface MediaToolPort<CONTEXT extends Record<string, unknown> = Record<string, unknown>> {
  generateImages(input: GenerateImagesInput, options: ToolExecutionOptions<CONTEXT>): Promise<GeneratedMediaOutput>;
  generateVideo(input: GenerateVideoInput, options: ToolExecutionOptions<CONTEXT>): Promise<GeneratedMediaOutput>;
}

/** One model-facing media contract shared by every host. Hosts provide only the
 * execution and persistence adapter behind this port. */
export function createMediaToolManifests<CONTEXT extends Record<string, unknown> = Record<string, unknown>>(
  port: MediaToolPort<CONTEXT>,
  options: { contextSchema?: FlexibleSchema<CONTEXT> } = {},
) {
  const imageManifest = defineAgentTool(
    "generate_images",
    tool<GenerateImagesInput, GeneratedMediaOutput | ToolEmission<GeneratedMediaOutput>, CONTEXT>({
      description:
        "Generate images with the configured Seedream capability from complete prompts and optional workspace image references. Include every image the user asks to use in reference_paths; video and audio paths are invalid. This call can take several minutes and returns only after durable generation and file publication finish. The host publishes the returned files. Continue with any remaining requested work.",
      inputSchema: generateImagesInputSchema,
      inputExamples: [
        {
          input: {
            prompts: ["A cinematic sunset over the ocean"],
            resolution: "2K",
            aspect_ratio: "16:9",
            reference_paths: [],
          },
        },
      ],
      strict: true,
      outputSchema: generatedMediaOutputSchema,
      ...(options.contextSchema ? { contextSchema: options.contextSchema } : {}),
      execute: async (input, options) => {
        const output = generatedMediaOutputSchema.parse(await port.generateImages(input, options));
        const requested = input.prompts.length;
        const published = output.files.length;
        if (published === requested) return output;
        return toolPartial(output, {
          code: "image_batch_incomplete",
          message: `请求生成 ${requested} 张图片，已发布 ${published} 张。`,
          retryable: false,
          details: { requested, published },
        });
      },
    }),
    {
      capability: "media",
      effect: "add",
      trust: "closed",
      execution: "durable",
      uiKind: "artifact",
    },
    {
      summary:
        "Generate or edit images and wait for their durable files. Search aliases: 图片生成, 图像生成, 图片编辑.",
      prerequisites: [
        "Immediately before every call, use ask_user once to confirm resolution, aspect ratio, and image count. Run this tool separately.",
      ],
      constraints: [
        "Preserve the user's prompt details and pass every user-designated image workspace_path in reference_paths in the intended order.",
        "Wait for the terminal tool result before answering.",
        "Use each published workspace_path for dependent media generation and Markdown links in your answer.",
      ],
      parallelizable: false,
    },
  );

  const videoManifest = defineAgentTool(
    "generate_video",
    tool<GenerateVideoInput, GeneratedMediaOutput, CONTEXT>({
      description:
        "Generate one new video clip with Seedance 2.5 from a complete prompt and optional workspace image, video, and audio references. Include every file the user asks to use in reference_paths. This call can take many minutes and returns only after the durable provider task completes and the video is published. The host publishes the returned files. Continue with any remaining requested work.",
      inputSchema: generateVideoInputSchema,
      inputExamples: [
        {
          input: {
            prompt: "A slow aerial push over a misty mountain lake at sunrise",
            reference_paths: [],
            duration_seconds: 5,
            resolution: "1080p",
            ratio: "16:9",
            generate_audio: true,
          },
        },
      ],
      strict: true,
      outputSchema: generatedMediaOutputSchema,
      ...(options.contextSchema ? { contextSchema: options.contextSchema } : {}),
      execute: (input, options) => port.generateVideo(input, options),
    }),
    {
      capability: "media",
      effect: "add",
      trust: "closed",
      execution: "durable",
      uiKind: "artifact",
    },
    {
      summary: "Generate a video clip and wait for its durable file. Search aliases: 视频生成, 生成视频.",
      prerequisites: [
        "Immediately before every call, use ask_user once to confirm resolution, aspect ratio, duration, and whether the output includes audio. Run this tool separately.",
      ],
      constraints: [
        "Preserve the user's prompt details and pass every user-designated image, video, and audio workspace_path in reference_paths. Keep order within each media type and reference them in the prompt as 图片1/视频1/音频1, etc.",
        "Do not create a storyboard approval workflow. Wait for the terminal tool result before answering.",
        "Use the published workspace_path for dependent media generation and Markdown links in your answer.",
      ],
      parallelizable: false,
    },
  );

  return [imageManifest, videoManifest].map((manifest) => withToolExposure(manifest, "deferred"));
}
