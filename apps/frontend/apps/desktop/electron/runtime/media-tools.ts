import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import {
  generateImagesInputSchema,
  generateVideoInputSchema,
  type GenerateImagesInput,
  type GenerateVideoInput,
  type GeneratedMediaOutput,
} from "@repo/agent-runtime";
import { z } from "zod";

import type { LocalSessionSnapshot } from "../../contracts/bridge.generated";
import { MAX_FILE_BYTES } from "../local-user-message";
import { within } from "../sandboxing/path";
import { localFileMediaType } from "./media-types";

const MAX_LOCAL_MEDIA_BYTES = 512 * 1024 * 1024;

const remoteFileSchema = z.object({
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
  sizeBytes: z.number().int().positive().max(MAX_FILE_BYTES),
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

async function fileReference(sessionSnapshot: LocalSessionSnapshot, candidate: string, attachmentRoot: string) {
  const workspace = await realpath(sessionSnapshot.workspace);
  const requestedPath = isAbsolute(candidate) ? candidate : resolve(workspace, candidate);
  let path: string;
  try {
    path = await realpath(requestedPath);
  } catch {
    return null;
  }
  let allowed = within(workspace, path);
  try {
    allowed ||= within(await realpath(attachmentRoot), path);
  } catch {
    // The attachment directory is created lazily; a missing root cannot authorize a path.
  }
  if (!allowed) throw new Error(`本地参考媒体 ${candidate} 超出工作区或会话附件目录`);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FILE_BYTES) {
    throw new Error(`本地参考媒体 ${candidate} 不是可用的普通文件或超过 10 MiB`);
  }
  const mediaType = localFileMediaType(path, true);
  if (mediaType === "application/octet-stream") throw new Error(`无法识别本地参考媒体 ${candidate} 的类型`);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return { path, filename: basename(path), mediaType, sizeBytes: info.size, sha256: digest.digest("hex") };
  } finally {
    await handle.close();
  }
}

export async function resolveLocalMediaReferences(
  sessionSnapshot: LocalSessionSnapshot,
  paths: string[],
  acceptedMediaPrefixes: readonly string[],
  attachmentRoot: string,
) {
  return Promise.all(
    [...new Set(paths)].map(async (path): Promise<RemoteMediaReference> => {
      const reference = await fileReference(sessionSnapshot, path, attachmentRoot);
      if (!reference) throw new Error(`找不到本地参考媒体 ${path}`);
      if (!acceptedMediaPrefixes.some((prefix) => reference.mediaType.startsWith(prefix))) {
        throw new Error(`本地参考媒体 ${path} 的类型 ${reference.mediaType} 不适用于当前工具`);
      }
      return reference;
    }),
  );
}

function safeFilename(value: string, index: number): string {
  const candidate = basename(value)
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .slice(0, 200);
  return candidate && candidate !== "." && candidate !== ".." ? candidate : `generated-${index + 1}`;
}

async function persistRemoteFile(
  sessionSnapshot: LocalSessionSnapshot,
  operationRef: string,
  file: z.infer<typeof remoteFileSchema>,
  filename: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const turnId = sessionSnapshot.turnId;
  if (!turnId) throw new Error("本地媒体生成缺少轮次标识");
  const workspace = await realpath(sessionSnapshot.workspace);
  if (!/^[a-f0-9]{64}$/.test(operationRef)) throw new Error("本地媒体操作标识无效");
  const directory = join(workspace, "generated-media", turnId, operationRef.slice(0, 16));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonicalDirectory = await realpath(directory);
  if (!within(workspace, canonicalDirectory)) throw new Error("本地媒体目录超出工作区");
  const target = join(canonicalDirectory, filename);
  const url = new URL(file.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("媒体下载地址无效");
  }
  const response = await fetch(url, { redirect: "error", signal });
  if (!response.ok || !response.body) throw new Error(`媒体下载失败（HTTP ${response.status}）`);
  const temporary = join(canonicalDirectory, `.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  const hash = createHash("sha256");
  let size = 0;
  try {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        signal?.throwIfAborted();
        size += chunk.value.byteLength;
        if (size > MAX_LOCAL_MEDIA_BYTES) throw new Error("媒体文件超过允许大小");
        hash.update(chunk.value);
        await handle.write(chunk.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    await handle.sync();
    const sha256 = hash.digest("hex");
    await handle.close();
    await rename(temporary, target);
    const workspacePath = relative(workspace, target);
    return {
      file_id: createHash("sha256")
        .update(JSON.stringify([turnId, operationRef, workspacePath]))
        .digest("hex")
        .slice(0, 32),
      filename,
      title: filename,
      media_type: file.mediaType,
      etag: `"${sha256.slice(0, 32)}"`,
      updated: false,
      size_bytes: size,
      workspace_path: workspacePath,
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function persistRemoteMedia(
  sessionSnapshot: LocalSessionSnapshot,
  operationRef: string,
  remote: RemoteMediaResult,
  input: GenerateImagesInput | GenerateVideoInput,
  signal?: AbortSignal,
): Promise<GeneratedMediaOutput> {
  const used = new Set<string>();
  const filenames = remote.files.map((file, index) => {
    const original = safeFilename(file.filename, index);
    if (!used.has(original)) {
      used.add(original);
      return original;
    }
    const dot = original.lastIndexOf(".");
    const stem = dot > 0 ? original.slice(0, dot) : original;
    const extension = dot > 0 ? original.slice(dot) : "";
    let suffix = 2;
    let candidate = `${stem}-${suffix}${extension}`;
    while (used.has(candidate)) candidate = `${stem}-${++suffix}${extension}`;
    used.add(candidate);
    return candidate;
  });
  const files = await Promise.all(
    remote.files.map((file, index) =>
      persistRemoteFile(sessionSnapshot, operationRef, file, filenames[index]!, signal),
    ),
  );
  const expectsImages = "prompts" in input;
  if ((expectsImages && remote.kind !== "image") || (!expectsImages && remote.kind !== "video")) {
    throw new Error("媒体生成返回了错误的媒体类型");
  }
  return { files };
}
