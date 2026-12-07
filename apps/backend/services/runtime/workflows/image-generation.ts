import { getWorkflowMetadata } from "workflow";
import { z } from "zod";

import { mediaProviderCapabilitySchema } from "../src/infrastructure/provider/capability.js";

export const imageGenerationInputSchema = z.object({
  sessionId: z.string().optional(),
  provider: mediaProviderCapabilitySchema.refine((provider) => provider.providerKind === "image", {
    message: "image provider capability is required",
  }),
  prompts: z.array(z.string().min(1).max(4_000)).min(1).max(6),
  size: z.string().regex(/^\d+x\d+$/),
  references: z
    .array(
      z.object({
        assetId: z.string().uuid(),
        revisionId: z.string().uuid(),
        mediaType: z.string().regex(/^image\//),
      }),
    )
    .max(10),
  idempotencyKey: z.string().min(1).max(120),
});

export type ImageGenerationInput = z.infer<typeof imageGenerationInputSchema>;

type GeneratedImage = {
  url: string;
  filename: string;
  mediaType: string;
};
type FailedImage = { index: number; message: string };

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

function filename(prompt: string, extension: string, index: number): string {
  const slug =
    prompt
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "image";
  return index > 0 ? `${slug}-${index + 1}.${extension}` : `${slug}.${extension}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
}

async function generateOneImageStep(
  input: ImageGenerationInput & { prompt: string; index: number },
): Promise<{ ok: true; image: GeneratedImage } | { ok: false; failure: FailedImage }> {
  "use step";
  const { workflowRunId } = getWorkflowMetadata();
  const [cancellationModule, arkModule, storageModule] = await Promise.all([
    import("../src/application/tasks/cancellation.js"),
    import("../src/infrastructure/clients/ark.js"),
    import("../src/infrastructure/clients/storage-media.js"),
  ]);
  const { observeTaskCancellation } = cancellationModule;
  const { generateArkImageUrl } = arkModule;
  const { providerReferenceUrl } = storageModule;
  const cancellation = observeTaskCancellation(workflowRunId);
  try {
    const { validateMediaProviderCapability } = await import("../src/infrastructure/provider/capability-validation.js");
    const provider = await validateMediaProviderCapability(input.provider, "image");
    const referenceImages = await Promise.all(
      input.references.map((reference) =>
        providerReferenceUrl({
          assetId: reference.assetId,
          revisionId: reference.revisionId,
          maxDim: 4096,
          signal: cancellation.signal,
        }),
      ),
    );
    const generated = await generateArkImageUrl({
      baseUrl: provider.baseUrl,
      accessToken: provider.accessToken,
      model: provider.model,
      prompt: input.prompt,
      references: referenceImages,
      size: input.size,
      signal: cancellation.signal,
    });
    const contentType = generated.outputFormat === "jpeg" ? "image/jpeg" : "image/png";
    return {
      ok: true,
      image: {
        url: generated.url,
        filename: filename(input.prompt, IMAGE_EXTENSIONS[contentType] ?? "png", input.index),
        mediaType: contentType,
      },
    };
  } catch (error) {
    if (cancellation.signal.aborted) throw error;
    return { ok: false, failure: { index: input.index, message: errorMessage(error) } };
  } finally {
    cancellation.dispose();
  }
}

// A lost provider response may already represent a paid image. Never replay this
// step automatically because the provider API has no idempotency contract.
generateOneImageStep.maxRetries = 0;

async function claimTask(taskId: string): Promise<void> {
  "use step";
  const { claimTaskStep } = await import("../src/application/tasks/binding.js");
  await claimTaskStep(taskId);
}

export async function imageGenerationWorkflow(input: ImageGenerationInput, taskId: string) {
  "use workflow";
  await claimTask(taskId);
  const images: GeneratedImage[] = [];
  const failedItems: FailedImage[] = [];
  for (const [index, prompt] of input.prompts.entries()) {
    const result = await generateOneImageStep({ ...input, prompt, index });
    if (result.ok) images.push(result.image);
    else failedItems.push(result.failure);
  }
  if (images.length === 0) {
    throw new Error(failedItems[0]?.message ?? "image generation failed");
  }
  return {
    images,
    count: input.prompts.length,
    failed: failedItems.length,
    ...(failedItems.length ? { failedItems } : {}),
  };
}
