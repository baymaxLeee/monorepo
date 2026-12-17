import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_FILE_PARTS, prepareAttachment } from "@repo/runtime-local/attachments";
import type { LocalUserMessagePart } from "@repo/runtime-local/bridge";
import type { LocalClient } from "@repo/runtime-local/client";

export type DraftPart = { type: "text"; text: string } | { type: "file"; path: string };

export type DraftImage = { start: number; end: number; path: string };
export type ImageDraft = { raw: string; images: DraftImage[] };

// Terminal drops are path strings. Decode Finder quoting without shell expansion.
const words = /(?:^|(?<=\s))(@?)("(?:[^"\\]|\\.)*"|'[^']*'|(?:\\.|[^\s"'\\])+)(?=\s|$)/gu;

function filePath(raw: string, cwd = process.cwd()) {
  const word = raw.startsWith("'") ? raw.slice(1, -1) : raw.replace(/^"|"$/g, "").replace(/\\(.)/gu, "$1");
  if (word.startsWith("file://")) return fileURLToPath(word);
  if (word.startsWith("~/")) return resolve(homedir(), word.slice(2));
  if (/^(?:\.{1,2}\/|\/)/u.test(word)) return resolve(cwd, word);
  return undefined;
}

// Keep the draft editable and self-contained, including after undo or history recall.
export function fileToken(path: string, cwd = process.cwd()) {
  const local = relative(cwd, path);
  const candidates = [path, local.startsWith("../") ? local : "./" + local];
  if (path.startsWith(homedir() + "/")) candidates.push("~" + path.slice(homedir().length));
  const shortest = candidates.reduce((a, b) => (a.length < b.length ? a : b));
  return "@" + (/[\s"'\\]/u.test(shortest) ? JSON.stringify(shortest) : shortest);
}

export function imageLabel(number: number) {
  return "[Image #" + number + "]";
}

// Mark only a paste made entirely of files. A path mentioned in prose stays literal.
export function pastedPaths(value: string) {
  const raw = value.trim();
  if (!/^["']?(?:\/|~\/|file:\/\/)/u.test(raw)) return;
  const files: string[] = [];
  try {
    if (raw.startsWith("/") && /\s/.test(raw) && lstatSync(raw, { throwIfNoEntry: false })?.isFile()) {
      files.push(raw);
    } else {
      let end = 0;
      for (const match of raw.matchAll(words)) {
        if (match[1] || raw.slice(end, match.index).trim()) return;
        const path = filePath(match[2]!);
        if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
        files.push(path);
        end = match.index + match[0].length;
      }
      if (end !== raw.length) return;
    }
  } catch {
    return;
  }
  return files;
}

function parseDraft(text: string, cwd: string): DraftPart[] {
  const parts: DraftPart[] = [];
  let start = 0;
  for (const match of text.matchAll(words)) {
    if (!match[1]) continue;
    const path = filePath(match[2]!, cwd);
    if (!path) continue;
    if (match.index > start) parts.push({ type: "text", text: text.slice(start, match.index) });
    parts.push({ type: "file", path });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ type: "text", text: text.slice(start) });
  return parts;
}

export function validateFiles(count: number) {
  if (count > MAX_FILE_PARTS) throw new Error("A message can have up to " + MAX_FILE_PARTS + " attachments.");
}

export function draftParts(text: string, cwd = process.cwd(), images: DraftImage[] = []) {
  const parts: DraftPart[] = [];
  let cursor = 0;
  for (const { start, end, path } of images) {
    parts.push(...parseDraft(text.slice(cursor, start), cwd), { type: "file", path });
    cursor = end;
  }
  parts.push(...parseDraft(text.slice(cursor), cwd));
  validateFiles(parts.filter((part) => part.type === "file").length);
  return parts;
}

async function fileOperation<T>(path: string, operation: Promise<T>) {
  try {
    return await operation;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const name = basename(path);
    if (code === "ENOENT" || code === "ENOTDIR")
      throw new Error("Attachment not found: " + name + ". Check the path or drop the file again.", { cause: error });
    if (code === "EACCES" || code === "EPERM")
      throw new Error("Could not read " + name + ". Check the file permissions.", { cause: error });
    throw error;
  }
}

// Validate all selections before opening a session. The host must still
// authorize each reference before any file bytes can be imported.
export async function prepareDraft(draft: DraftPart[]) {
  const prepared = await Promise.all(
    draft.map(async (part) => {
      if (part.type === "text") return part;
      const upload = await fileOperation(part.path, prepareAttachment(part.path));
      return (client: LocalClient, id: string) => fileOperation(part.path, upload(client, id));
    }),
  );
  return async (client: LocalClient, id: string) => {
    const parts: LocalUserMessagePart[] = [];
    for (const part of prepared) parts.push(typeof part === "function" ? await part(client, id) : part);
    if (!parts.some((part) => part.type === "text" && part.text.trim())) {
      parts.push({ type: "text", text: "Please review the attached files." });
    }
    return parts;
  };
}
