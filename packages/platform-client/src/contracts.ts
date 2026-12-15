import { z } from "zod";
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

export type GenerateImagesInput = z.infer<typeof generateImagesInputSchema>;
export type GenerateVideoInput = z.infer<typeof generateVideoInputSchema>;
export const webSearchInputSchema = z.object({
  query: z.string().min(1).max(2_000).describe("Focused natural-language search query."),
  max_results: z.number().int().min(1).max(8).default(5).describe("Maximum sources to return."),
  category: z.enum(["news", "research_paper"]).optional(),
  time_range: z.enum(["day", "week", "month", "year"]).optional(),
  start_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  end_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export const webSearchOutputSchema = z.object({
  query: z.string(),
  untrusted: z.literal(true),
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      published_date: z.string().nullable(),
      score: z.number().nullable(),
    }),
  ),
});
export type WebSearchInput = z.infer<typeof webSearchInputSchema>;
export type WebSearchOutput = z.infer<typeof webSearchOutputSchema>;
