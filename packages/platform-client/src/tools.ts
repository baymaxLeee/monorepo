import { z } from "zod";

import {
  generateImagesInputSchema,
  generateVideoInputSchema,
  type GenerateImagesInput,
  type GenerateVideoInput,
} from "./contracts.js";
import { classifyModelNetworkFailure } from "./network.js";
export const mediaRequestIdentitySchema = z.object({
  tool: z.enum(["generate_images", "generate_video"]),
  ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
});

export const remoteFileSchema = z.object({
  filename: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(255),
  url: z.url().max(8192),
});

export const remoteMediaResultSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("image"),
    files: z.array(remoteFileSchema).min(1).max(6),
    count: z.number().int().positive(),
    failed: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("video"),
    files: z.array(remoteFileSchema).length(1),
    durationSeconds: z.number().int().nullable(),
  }),
]);

export type RemoteMediaResult = z.infer<typeof remoteMediaResultSchema>;
export type RemoteMediaReference = {
  path: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
};
export type RemoteMediaRequest =
  | { tool: "generate_images"; ownerRef: string; input: GenerateImagesInput; references: RemoteMediaReference[] }
  | { tool: "generate_video"; ownerRef: string; input: GenerateVideoInput; references: RemoteMediaReference[] };

const remoteMediaReferenceSchema = z.object({
  path: z.string().min(1).max(4096),
  filename: z.string().min(1).max(1024),
  mediaType: z.string().regex(/^(?:image|video|audio)\/[\w.+-]+$/),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(10 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const remoteMediaRequestSchema = z.discriminatedUnion("tool", [
  z.object({
    tool: z.literal("generate_images"),
    ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
    input: generateImagesInputSchema,
    references: z.array(remoteMediaReferenceSchema).max(10),
  }),
  z.object({
    tool: z.literal("generate_video"),
    ownerRef: z.string().regex(/^[a-f0-9]{64}$/),
    input: generateVideoInputSchema,
    references: z.array(remoteMediaReferenceSchema).max(50),
  }),
]);

export async function rejectedResponseMessage(response: Response) {
  let message = `模型请求失败（HTTP ${response.status}）`;
  try {
    const body: unknown = await response.json();
    if (
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { message?: unknown }).message === "string"
    ) {
      const candidate = (body as { message: string }).message.trim();
      if (candidate && candidate.length <= 200) message = candidate;
    }
  } catch {
    // The status remains authoritative when a proxy returns a non-JSON error body.
  }
  return message;
}

function waitForMediaReconnect(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function isRetryableMediaResponse(response: Response): Promise<boolean> {
  if (![502, 503, 504].includes(response.status)) return false;
  try {
    const body: unknown = await response.clone().json();
    return !(
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (body as { code?: unknown }).code === "media_generation_failed"
    );
  } catch {
    return true;
  }
}

export type ToolsPath = "/search" | "/generations/references" | "/generations" | "/generations/cancel";
export type ToolsTransport = (path: ToolsPath, init: RequestInit) => Promise<Response>;

export function requestSearch(send: ToolsTransport, input: unknown, signal?: AbortSignal) {
  return send("/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
}

export async function submitMedia(
  fetchApi: ToolsTransport,
  request: RemoteMediaRequest,
  signal: AbortSignal,
  upload: (ref: RemoteMediaReference, index: number, url: string, signal: AbortSignal) => Promise<void>,
) {
  const requestedPaths = [...new Set(request.input.reference_paths)];
  if (requestedPaths.length !== request.references.length) {
    throw new Error("媒体引用与模型请求不一致");
  }
  const references: Array<(typeof request.references)[number] & { uploadId: string }> = [];
  for (const [index, reference] of request.references.entries()) {
    const requestedPath = requestedPaths[index];
    const planned = await fetchApi("/generations/references", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerRef: request.ownerRef, index, ...reference, path: requestedPath }),
      signal,
    });
    if (!planned.ok) throw new Error(await rejectedResponseMessage(planned));
    const plan = z
      .object({ uploadId: z.uuid(), uploadUrl: z.string().min(1), completed: z.boolean() })
      .parse(await planned.json());
    if (!plan.completed) {
      await upload(reference, index, plan.uploadUrl, signal);
    }
    references.push({ ...reference, path: requestedPath, uploadId: plan.uploadId });
  }
  const body = JSON.stringify({ ...request, references });
  let delayMs = 250;
  for (;;) {
    signal.throwIfAborted();
    try {
      const response = await fetchApi("/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal,
      });
      if (!(await isRetryableMediaResponse(response))) return response;
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (!classifyModelNetworkFailure(error)) throw error;
    }
    await waitForMediaReconnect(delayMs, signal);
    delayMs = Math.min(delayMs * 2, 5_000);
  }
}
export async function cancelMedia(
  fetchApi: ToolsTransport,
  identity: z.infer<typeof mediaRequestIdentitySchema>,
  signal?: AbortSignal,
) {
  const response = await fetchApi("/generations/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(identity),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(await rejectedResponseMessage(response));
  return z.object({ status: z.enum(["cancelled", "completed", "failed"]) }).parse(await response.json()).status;
}
