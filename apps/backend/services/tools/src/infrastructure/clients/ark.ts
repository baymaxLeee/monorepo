import { gatewayFetch } from "@backend/platform-node/provider-url";

import { clampArkDuration } from "../../application/video/limits.js";

const VIDEO_TASKS_PATH = "/contents/generations/tasks";

export interface SeedanceCaps {
  maxClipSeconds: number;
  durationField: "duration" | "seconds";
  maxReferenceImages: number;
  maxReferenceVideos: number;
  maxReferenceAudios: number;
  audioOnlyReference: boolean;
}

export function seedanceCaps(model: string): SeedanceCaps {
  const m = (model ?? "").toLowerCase();
  if (/seedance[-_ ]?2[-_. ]?5.*flash/.test(m)) {
    return {
      maxClipSeconds: 30,
      durationField: "duration",
      maxReferenceImages: 10,
      maxReferenceVideos: 5,
      maxReferenceAudios: 5,
      audioOnlyReference: true,
    };
  }
  if (/seedance[-_ ]?2[-_. ]?5([-_.]|$)/.test(m)) {
    return {
      maxClipSeconds: 30,
      durationField: "duration",
      maxReferenceImages: 30,
      maxReferenceVideos: 10,
      maxReferenceAudios: 10,
      audioOnlyReference: true,
    };
  }
  if (/seedance[-_ ]?2([-_.]|$)/.test(m)) {
    return {
      maxClipSeconds: 15,
      durationField: "duration",
      maxReferenceImages: 9,
      maxReferenceVideos: 3,
      maxReferenceAudios: 3,
      audioOnlyReference: false,
    };
  }
  return {
    maxClipSeconds: 10,
    durationField: "seconds",
    maxReferenceImages: 1,
    maxReferenceVideos: 0,
    maxReferenceAudios: 0,
    audioOnlyReference: false,
  };
}

export class ArkRequestError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, detail: string) {
    super(`ark request failed: ${status} ${detail}`.trim());
    this.name = "ArkRequestError";
    this.status = status;
    this.retryable = status === 429 || status >= 500;
  }
}

export type ArkVideoStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | (string & {});

export interface ArkVideoSnapshot {
  status: ArkVideoStatus;
  videoUrl?: string;
  error?: string;
}

export type ArkMediaType = "image" | "video" | "audio";
export interface ArkMediaRef {
  url: string;
  type: ArkMediaType;
}

const SEEDANCE_REFERENCE_MEDIA_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/bmp",
  "image/tiff",
  "image/gif",
  "image/heic",
  "image/heif",
  "video/mp4",
  "video/quicktime",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
]);

export function supportsSeedanceReferenceMediaType(mediaType: string): boolean {
  return SEEDANCE_REFERENCE_MEDIA_TYPES.has(mediaType.toLowerCase());
}

export function validateSeedanceReferences(model: string, mediaTypes: readonly string[]): void {
  const caps = seedanceCaps(model);
  const counts = { image: 0, video: 0, audio: 0 };
  for (const mediaType of mediaTypes) {
    if (!supportsSeedanceReferenceMediaType(mediaType)) {
      throw new Error(`video model ${model} does not support reference media type ${mediaType}`);
    }
    const type = mediaType.split("/", 1)[0] as keyof typeof counts;
    counts[type] += 1;
  }
  if (
    counts.image > caps.maxReferenceImages ||
    counts.video > caps.maxReferenceVideos ||
    counts.audio > caps.maxReferenceAudios
  ) {
    throw new Error(
      `video model ${model} supports at most ${caps.maxReferenceImages} image, ${caps.maxReferenceVideos} video, and ${caps.maxReferenceAudios} audio references`,
    );
  }
  if (mediaTypes.length > 0 && counts.audio === mediaTypes.length && !caps.audioOnlyReference) {
    throw new Error(`video model ${model} does not support audio-only references`);
  }
}

export function arkApiRoot(baseUrl: string): string {
  let root = baseUrl.trim().replace(/\/+$/, "");
  for (const suffix of [VIDEO_TASKS_PATH, "/images/generations", "/responses"]) {
    if (root.endsWith(suffix)) {
      root = root.slice(0, -suffix.length).replace(/\/+$/, "");
      break;
    }
  }
  return root;
}

type ArkContentItem =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string }; role: "reference_image" }
  | { type: "video_url"; video_url: { url: string }; role: "reference_video" }
  | { type: "audio_url"; audio_url: { url: string }; role: "reference_audio" };

function arkReferenceContent(reference: ArkMediaRef): ArkContentItem {
  if (reference.type === "image") {
    return { type: "image_url", image_url: { url: reference.url }, role: "reference_image" };
  }
  if (reference.type === "video") {
    return { type: "video_url", video_url: { url: reference.url }, role: "reference_video" };
  }
  return { type: "audio_url", audio_url: { url: reference.url }, role: "reference_audio" };
}

export async function createArkVideoTask(input: {
  baseUrl: string;
  accessToken: string;
  model: string;
  prompt: string;
  references: ArkMediaRef[];
  seconds: number;
  seed?: number;
  ratio: string;
  resolution: string;
  generateAudio: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  const caps = seedanceCaps(input.model);
  const url = `${arkApiRoot(input.baseUrl)}${VIDEO_TASKS_PATH}`;

  const content: ArkContentItem[] = [{ type: "text", text: input.prompt }];
  for (const reference of input.references) {
    content.push(arkReferenceContent(reference));
  }

  const inReferenceMode = input.references.length > 0;
  const durationSeconds = clampArkDuration(input.seconds);
  const durationValue = caps.durationField === "duration" ? durationSeconds : String(durationSeconds);

  const body: Record<string, unknown> = {
    model: input.model,
    content,
    ratio: input.ratio,
    resolution: input.resolution,
    generate_audio: input.generateAudio,
    output_format: "mp4",
    ...(inReferenceMode ? { omni_reference_task_type: "reference" } : {}),
    ...(input.seed != null ? { seed: input.seed } : {}),
    [caps.durationField]: durationValue,
  };

  const response = await gatewayFetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: input.signal,
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new ArkRequestError(response.status, detail);
  }
  const data = (await response.json()) as { id?: string };
  if (!data.id) {
    throw new Error("ark create video task returned no task id");
  }
  console.log("[tools-server] ark video task created", {
    taskId: data.id,
    requestedSeconds: input.seconds,
    durationSent: durationValue,
    referenceImages: input.references.filter((reference) => reference.type === "image").length,
    referenceVideos: input.references.filter((reference) => reference.type === "video").length,
    referenceAudios: input.references.filter((reference) => reference.type === "audio").length,
    mode: inReferenceMode ? "reference" : "text",
  });
  return data.id;
}

export async function generateArkImageUrl(input: {
  baseUrl: string;
  accessToken: string;
  model: string;
  prompt: string;
  references?: string[];
  size: string;
  signal?: AbortSignal;
}): Promise<{ url: string; outputFormat: string }> {
  const url = `${arkApiRoot(input.baseUrl)}/images/generations`;
  const response = await gatewayFetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: input.model,
      prompt: input.prompt,
      ...(input.references?.length
        ? { image: input.references.length === 1 ? input.references[0] : input.references }
        : {}),
      size: input.size,
      output_format: "png",
      response_format: "url",
    }),
    signal: input.signal,
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`ark image generation failed: ${response.status} ${detail}`);
  }
  const data = (await response.json()) as { data?: Array<{ url?: string; output_format?: string }> };
  const generated = data.data?.[0];
  const imageUrl = generated?.url;
  if (!imageUrl) {
    throw new Error("ark image generation returned no url");
  }
  return { url: imageUrl, outputFormat: generated.output_format ?? "png" };
}

export async function getArkVideoTask(input: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  signal?: AbortSignal;
}): Promise<ArkVideoSnapshot> {
  const url = `${arkApiRoot(input.baseUrl)}${VIDEO_TASKS_PATH}/${encodeURIComponent(input.taskId)}`;
  const response = await gatewayFetch(url, {
    headers: { Authorization: `Bearer ${input.accessToken}` },
    signal: input.signal,
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`ark query video task failed: ${response.status} ${detail}`);
  }
  const data = (await response.json()) as {
    status?: string;
    content?: { video_url?: string } | null;
    duration?: number;
    error?: unknown;
  };
  const error =
    typeof data.error === "string" ? data.error : data.error ? JSON.stringify(data.error).slice(0, 500) : undefined;
  const status = (data.status as ArkVideoStatus) ?? "unknown";
  if (status === "succeeded") {
    console.log("[tools-server] ark video task succeeded", {
      taskId: input.taskId,
      actualDuration: data.duration ?? null,
    });
  }
  return {
    status,
    videoUrl: data.content?.video_url,
    error,
  };
}

export async function deleteArkVideoTask(input: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  signal?: AbortSignal;
}): Promise<void> {
  const url = `${arkApiRoot(input.baseUrl)}${VIDEO_TASKS_PATH}/${encodeURIComponent(input.taskId)}`;
  const response = await gatewayFetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${input.accessToken}` },
    signal: input.signal,
  });
  if (!response.ok && response.status !== 404) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`ark cancel video task failed: ${response.status} ${detail}`);
  }
}
