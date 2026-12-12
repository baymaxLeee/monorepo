import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

import { isBinaryFileMediaType, localFileMediaType } from "./runtime/media-types";
import { within } from "./sandboxing/path";

const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const MAX_EDITABLE_FILE_BYTES = 2 * 1024 * 1024;
async function safePath(root: string, path: string, create = false): Promise<string> {
  const target = resolve(root, path);
  if (!within(root, target)) throw new Error("文件不在授权工作目录内");
  let cursor = target;
  for (;;) {
    try {
      const canonical = await realpath(cursor);
      if (!within(root, canonical)) throw new Error("符号链接指向工作目录之外");
      break;
    } catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT" || cursor === root) throw error;
      cursor = dirname(cursor);
    }
  }
  return target;
}
async function run(input: {
  root: string;
  attachmentRoot?: string;
  operation: string;
  path: string;
  content?: string;
  expectedHash?: string | null;
}) {
  const readOnly = input.operation === "read" || input.operation === "readOptional";
  const absolute = resolve(input.root, input.path);
  const root =
    readOnly && input.attachmentRoot && within(input.attachmentRoot, absolute) ? input.attachmentRoot : input.root;
  let path: string;
  try {
    path = await safePath(root, absolute, input.operation === "write");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && input.operation === "readOptional") return null;
    throw error;
  }
  if (input.operation === "list") {
    const items = await readdir(path, { withFileTypes: true });
    return items
      .map((item) => ({ name: item.name, directory: item.isDirectory(), symlink: item.isSymbolicLink() }))
      .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  }
  if (input.operation === "stat") {
    const info = await lstat(path);
    return { size: info.size, directory: info.isDirectory(), symlink: info.isSymbolicLink() };
  }
  if (input.operation === "inspect") {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error("仅支持普通文件，拒绝符号链接和硬链接");
      const digest = createHash("sha256");
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let position = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        digest.update(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
      return { size: info.size, etag: `"${digest.digest("hex").slice(0, 32)}"` };
    } finally {
      await handle.close();
    }
  }
  if (input.operation === "read" || input.operation === "readOptional") {
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && input.operation === "readOptional") return null;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error("仅支持普通文件，拒绝符号链接和硬链接");
      const declaredMediaType = localFileMediaType(path, false);
      if (isBinaryFileMediaType(declaredMediaType)) {
        return {
          kind: "binary",
          path,
          device: info.dev,
          inode: info.ino,
          mediaType: localFileMediaType(path, true),
        };
      }
      if (info.size > MAX_EDITABLE_FILE_BYTES) throw new Error("文本编辑上限为 2 MiB；可使用外部应用或命令处理该文件");
      const original = await handle.readFile();
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(original);
      } catch {
        return {
          kind: "binary",
          path,
          device: info.dev,
          inode: info.ino,
          mediaType: localFileMediaType(path, true),
        };
      }
      if (content.includes("\0")) {
        return {
          kind: "binary",
          path,
          device: info.dev,
          inode: info.ino,
          mediaType: localFileMediaType(path, true),
        };
      }
      return { kind: "text", content, hash: hash(original), mediaType: declaredMediaType };
    } finally {
      await handle.close();
    }
  }
  let original: Buffer | null;
  let mode = 0o600;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) throw new Error("仅支持普通文件，拒绝符号链接和硬链接");
    mode = info.mode & 0o777;
    original = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && input.operation === "readOptional") return null;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || input.operation !== "write") throw error;
    original = null;
  }
  if (input.operation === "delete") {
    if (!original) throw new Error("文件不存在");
    if (hash(original) !== input.expectedHash) throw new Error("文件已改变，请重新读取后删除");
    const latest = await readFile(path).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (!latest || hash(latest) !== input.expectedHash) throw new Error("文件在删除期间改变，请重新读取");
    await unlink(path);
    return { deleted: true };
  }
  if (input.operation !== "write") throw new Error("不支持的文件操作");
  if (typeof input.content !== "string" || Buffer.byteLength(input.content) > 2 * 1024 * 1024)
    throw new Error("文件内容无效或过大");
  if ((original ? hash(original) : null) !== input.expectedHash)
    throw new Error("文件已改变，请重新读取后保存；当前草稿已保留");
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.desktop-${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", mode);
    try {
      await handle.chmod(mode);
      await handle.writeFile(input.content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Recheck immediately before replacement. External editors are not subject
    // to our queue; this is optimistic concurrency, not a filesystem transaction.
    const latest = await readFile(path).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if ((latest ? hash(latest) : null) !== input.expectedHash) throw new Error("文件在保存期间改变，请重新读取");
    await rename(temporary, path);
    return { hash: hash(Buffer.from(input.content)) };
  } finally {
    await rm(temporary, { force: true });
  }
}

const lines = createInterface({ input: process.stdin });
lines.once("line", (line) => {
  lines.close();
  process.stdin.destroy();
  void run(JSON.parse(line))
    .then((result) => {
      process.stdout.write(JSON.stringify(result));
    })
    .catch((error: unknown) => {
      process.stderr.write(error instanceof Error ? error.message : "文件操作失败");
      process.exitCode = 1;
    });
});
