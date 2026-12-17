import { setTimeout as delay } from "node:timers/promises";

import type { GenerateImagesInput, GenerateVideoInput } from "@repo/platform-client/contracts";
import { z } from "zod";

import type { MediaCapabilities } from "./capability.js";
import type { TaskService } from "./tasks/service.js";

// The application watcher owns reconciliation. A disconnected HTTP request
// must release its wait without cancelling that watcher or the paid operation.
async function waitForCompletion(tasks: TaskService, taskId: string, runId: string, signal?: AbortSignal) {
  const completion = tasks.waitForTaskCompletion(taskId, runId);
  if (!signal) return completion;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await Promise.race([completion, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function runDurableTask(
  tasks: TaskService,
  input: { type: string; ownerRef: string; payload: unknown },
  signal?: AbortSignal,
) {
  const owner = { service: "tools", ref: input.ownerRef };
  const admitted = await tasks.createTask({ ...input, ownerService: owner.service });
  for (;;) {
    signal?.throwIfAborted();
    const { task, workflowRunId } = await tasks.getTaskWatchSource(admitted.id, owner);
    if (task.status === "completed") return task;
    if (task.status === "cancelled" || task.status === "failed") throw new Error(task.status);
    if (workflowRunId) await waitForCompletion(tasks, task.id, workflowRunId, signal);
    else await delay(250, undefined, { signal });
  }
}

export const generatedTaskFileSchema = z.object({
  url: z.url().max(8192),
  filename: z.string().min(1),
  mediaType: z.string().min(1),
});
export type GeneratedTaskFile = z.infer<typeof generatedTaskFileSchema>;

const imageTaskResultSchema = z.object({
  images: z.array(generatedTaskFileSchema).min(1),
  count: z.number().int().positive(),
  failed: z.number().int().nonnegative(),
});

const videoTaskResultSchema = z.object({
  video: generatedTaskFileSchema,
  durationSeconds: z.number().int().nullable(),
});

const DEFAULT_SEEDREAM_MODEL = "doubao-seedream-5-5-261028";
const DEFAULT_SEEDANCE_MODEL = "doubao-seedance-2-5-260628";

const imageSizes: Record<GenerateImagesInput["resolution"], Record<GenerateImagesInput["aspect_ratio"], string>> = {
  "1K": {
    "1:1": "1024x1024",
    "4:3": "1152x864",
    "3:4": "864x1152",
    "16:9": "1424x800",
    "9:16": "800x1424",
    "3:2": "1248x832",
    "2:3": "832x1248",
    "21:9": "1568x672",
  },
  "1.5K": {
    "1:1": "1536x1536",
    "4:3": "1792x1344",
    "3:4": "1344x1792",
    "16:9": "2048x1152",
    "9:16": "1152x2048",
    "3:2": "1872x1248",
    "2:3": "1248x1872",
    "21:9": "2352x1008",
  },
  "2K": {
    "1:1": "2048x2048",
    "4:3": "2368x1776",
    "3:4": "1776x2368",
    "16:9": "2816x1584",
    "9:16": "1584x2816",
    "3:2": "2496x1664",
    "2:3": "1664x2496",
    "21:9": "3136x1344",
  },
};

export function selectMediaProvider(media: MediaCapabilities, kind: "image" | "video") {
  const candidates = media.providers.filter((candidate) => candidate.providerKind === kind);
  const expected = kind === "video" ? DEFAULT_SEEDANCE_MODEL : DEFAULT_SEEDREAM_MODEL;
  const provider =
    candidates.find((candidate) => candidate.isDefault && candidate.model.toLowerCase() === expected) ??
    candidates.find((candidate) => candidate.model.toLowerCase() === expected) ??
    (kind === "image"
      ? (candidates.find((candidate) => candidate.isDefault && candidate.model.toLowerCase().includes("seedream")) ??
        candidates.find((candidate) => candidate.model.toLowerCase().includes("seedream")))
      : undefined);
  if (!provider) throw new Error(`the ${kind} capability requires configured model ${expected}`);
  const { isDefault: _default, ...reference } = provider;
  return reference;
}

export async function runImageMediaTask(
  tasks: TaskService,
  input: {
    ownerRef: string;
    media: MediaCapabilities;
    request: GenerateImagesInput;
    references: Array<{ assetId: string; revisionId: string; mediaType: string }>;
    signal?: AbortSignal;
  },
) {
  const task = await runDurableTask(
    tasks,
    {
      type: "image-generation",
      ownerRef: input.ownerRef,
      payload: {
        provider: selectMediaProvider(input.media, "image"),
        prompts: input.request.prompts,
        references: input.references,
        size: imageSizes[input.request.resolution][input.request.aspect_ratio],
        idempotencyKey: input.ownerRef,
      },
    },
    input.signal,
  );
  return { task, result: imageTaskResultSchema.parse(task.result) };
}

export async function runVideoMediaTask(
  tasks: TaskService,
  input: {
    ownerRef: string;
    media: MediaCapabilities;
    request: GenerateVideoInput;
    references: Array<{ assetId: string; revisionId: string; mediaType: string }>;
    filename: string;
    signal?: AbortSignal;
  },
) {
  const task = await runDurableTask(
    tasks,
    {
      type: "video-generation",
      ownerRef: input.ownerRef,
      payload: {
        provider: selectMediaProvider(input.media, "video"),
        prompt: input.request.prompt,
        references: input.references,
        ratio: input.request.ratio,
        resolution: input.request.resolution,
        durationSeconds: input.request.duration_seconds,
        generateAudio: input.request.generate_audio,
        filename: input.filename,
        idempotencyKey: input.ownerRef,
      },
    },
    input.signal,
  );
  return { task, result: videoTaskResultSchema.parse(task.result) };
}
