import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";

import {
  type GenerateImagesInput,
  type GenerateVideoInput,
  type GeneratedImagesOutput,
  type GeneratedVideoOutput,
} from "@repo/agent-runtime";
import { z } from "zod";

import type { LocalThread } from "../../contracts/bridge.generated";
import { MAX_FILE_BYTES } from "../local-user-message";
import { within } from "../sandbox";

const MAX_LOCAL_MEDIA_BYTES = 512 * 1024 * 1024;

const remoteFileSchema = z.object({
  filename: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(255),
  sizeBytes: z.number().int().nonnegative().max(MAX_LOCAL_MEDIA_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  url: z.url().max(8192),
  expiresAt: z.iso.datetime({ offset: true }),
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
  fileId: string;
  filename: string;
  mediaType: string;
  bytesBase64: string;
};
export type RemoteMediaRequest =
  | { tool: "generate_images"; ownerRef: string; input: GenerateImagesInput; references: RemoteMediaReference[] }
  | { tool: "generate_video"; ownerRef: string; input: GenerateVideoInput; references: RemoteMediaReference[] };

function localOutputReference(value: unknown, fileId: string): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = localOutputReference(item, fileId);
      if (found) return found;
    }
    return null;
  }
  const row = value as Record<string, unknown>;
  if (row.file_id === fileId && typeof row.workspace_path === "string") return row;
  for (const item of Object.values(row)) {
    const found = localOutputReference(item, fileId);
    if (found) return found;
  }
  return null;
}

function inlineImageReference(thread: LocalThread, fileId: string) {
  for (const message of thread.messages.toReversed()) {
    const parts = message.parts.flatMap((part) => (part.type === "steering-message" ? part.parts : [part]));
    for (const part of parts.toReversed()) {
      if (
        part.type === "file" &&
        part.filename === fileId &&
        part.mediaType.startsWith("image/") &&
        part.url.startsWith("data:")
      ) {
        const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(part.url);
        if (!match || match[1]?.toLowerCase() !== part.mediaType.toLowerCase()) {
          throw new Error(`本地参考图片 ${fileId} 编码无效`);
        }
        return { filename: part.filename, mediaType: part.mediaType, bytesBase64: match[2]! };
      }
    }
  }
  return null;
}

const REFERENCE_MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

async function fileReference(thread: LocalThread, fileId: string, attachmentRoot: string) {
  const row = localOutputReference(thread.messages, fileId);
  const workspace = await realpath(thread.workspace);
  const requestedPath =
    row && typeof row.workspace_path === "string"
      ? join(workspace, row.workspace_path)
      : isAbsolute(fileId)
        ? fileId
        : resolve(workspace, fileId);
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
  if (!allowed) throw new Error(`本地参考媒体 ${fileId} 超出工作区或会话附件目录`);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FILE_BYTES) {
    throw new Error(`本地参考媒体 ${fileId} 不是可用的普通文件或超过 10 MiB`);
  }
  const mediaType =
    row && typeof row.media_type === "string"
      ? row.media_type
      : (REFERENCE_MEDIA_TYPES[extname(path).toLowerCase()] ?? "");
  if (!mediaType) throw new Error(`无法识别本地参考媒体 ${fileId} 的类型`);
  return {
    filename: row && typeof row.filename === "string" ? row.filename : basename(path),
    mediaType,
    bytesBase64: (await readFile(path)).toString("base64"),
  };
}

export async function resolveLocalMediaReferences(
  thread: LocalThread,
  fileIds: string[],
  acceptedMediaPrefixes: readonly string[],
  attachmentRoot: string,
) {
  return Promise.all(
    [...new Set(fileIds)].map(async (fileId): Promise<RemoteMediaReference> => {
      const reference = inlineImageReference(thread, fileId) ?? (await fileReference(thread, fileId, attachmentRoot));
      if (!reference) throw new Error(`找不到本地参考媒体 ${fileId}`);
      if (!acceptedMediaPrefixes.some((prefix) => reference.mediaType.startsWith(prefix))) {
        throw new Error(`本地参考媒体 ${fileId} 的类型 ${reference.mediaType} 不适用于当前工具`);
      }
      const bytes = Buffer.from(reference.bytesBase64, "base64");
      if (bytes.byteLength > MAX_FILE_BYTES || bytes.toString("base64") !== reference.bytesBase64) {
        throw new Error(`本地参考媒体 ${fileId} 编码无效或超过 10 MiB`);
      }
      return { fileId, ...reference };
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
  thread: LocalThread,
  operationRef: string,
  file: z.infer<typeof remoteFileSchema>,
  filename: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const turnId = thread.turnId;
  if (!turnId) throw new Error("本地媒体生成缺少轮次标识");
  const workspace = await realpath(thread.workspace);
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
        if (size > MAX_LOCAL_MEDIA_BYTES || size > file.sizeBytes) throw new Error("媒体文件超过允许大小");
        hash.update(chunk.value);
        await handle.write(chunk.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    await handle.sync();
    if (size !== file.sizeBytes || hash.digest("hex") !== file.sha256) throw new Error("媒体文件完整性校验失败");
    await handle.close();
    await rename(temporary, target);
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  const workspacePath = relative(workspace, target);
  return {
    file_id: createHash("sha256")
      .update(JSON.stringify([turnId, operationRef, workspacePath]))
      .digest("hex")
      .slice(0, 32),
    filename,
    title: filename,
    media_type: file.mediaType,
    kind: "artifact",
    etag: `"${file.sha256.slice(0, 32)}"`,
    updated: false,
    size_bytes: file.sizeBytes,
    workspace_path: workspacePath,
  };
}

export async function persistRemoteMedia(
  thread: LocalThread,
  operationRef: string,
  remote: RemoteMediaResult,
  input: GenerateImagesInput | GenerateVideoInput,
  signal?: AbortSignal,
): Promise<GeneratedImagesOutput | GeneratedVideoOutput> {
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
    remote.files.map((file, index) => persistRemoteFile(thread, operationRef, file, filenames[index]!, signal)),
  );
  if (remote.kind === "image") {
    return { kind: "image", images: files, count: remote.count, failed: remote.failed };
  }
  const file = files[0];
  if (!file || !("prompt" in input)) throw new Error("视频生成结果无效");
  return { kind: "video", file, prompt: input.prompt, duration_seconds: remote.durationSeconds };
}
