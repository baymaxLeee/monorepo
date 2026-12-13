import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_FILE_PARTS, referenceAttachment } from "@repo/local-agent-runtime/attachments";
import type { LocalUserMessagePart } from "@repo/local-agent-runtime/bridge";
import type { LocalClient } from "@repo/local-agent-runtime/client";

export type DraftPart = { type: "text"; text: string } | { type: "file"; path: string };

// Keep a bracketed drop separate from adjacent prose, including CJK text.
export function pastedText(value: string, before: string, after: string) {
  const raw = value.trim();
  if (!/^(?:["']?\/|file:\/\/)/u.test(raw) || /[\r\n]/.test(raw)) return value;
  const word = raw.startsWith("/") && /\s/.test(raw) && existsSync(raw) ? JSON.stringify(raw) : raw;
  return (before && !/\s$/.test(before) ? " " : "") + word + (!/^\s/.test(after) ? " " : "");
}

// A terminal drop carries text, not a browser File object. Recognize Finder
// quoting without shell expansion or command execution. A bare path always
// requires an explicit choice before reading its contents.
export async function draftParts(text: string, detectDrops: boolean): Promise<DraftPart[]> {
  const parts: DraftPart[] = [];
  let start = 0,
    files = 0;
  const words = /(?:^|(?<=\s))(@?)("(?:[^"\\]|\\.)*"|'[^']*'|(?:\\.|[^\s"'\\])+)(?=\s|$)/gu;
  for (const match of text.matchAll(words)) {
    const [, marker, raw] = match;
    const word = raw!.startsWith("'") ? raw!.slice(1, -1) : raw!.replace(/^"|"$/g, "").replace(/\\(.)/gu, "$1");
    if (!marker && (!detectDrops || !/^(?:\/|~\/|file:\/\/)/u.test(word))) continue;
    if (marker && !/^(?:\.{1,2}\/|\/|~\/|file:\/\/)/u.test(word)) continue;
    const path = word.startsWith("file://")
      ? fileURLToPath(word)
      : resolve(word.startsWith("~/") ? resolve(homedir(), word.slice(2)) : word);
    if (!marker && !(await lstat(path).catch(() => null))?.isFile()) continue;
    if (++files > MAX_FILE_PARTS) throw new Error("本地消息最多添加 " + MAX_FILE_PARTS + " 个附件");
    if (match.index > start) parts.push({ type: "text", text: text.slice(start, match.index) });
    parts.push({ type: "file", path });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ type: "text", text: text.slice(start) });
  return parts;
}

export async function materialize(
  client: LocalClient,
  id: string,
  draft: DraftPart[],
): Promise<LocalUserMessagePart[]> {
  const parts: LocalUserMessagePart[] = [];
  for (const part of draft) parts.push(part.type === "file" ? await referenceAttachment(client, id, part.path) : part);
  if (!parts.some((part) => part.type === "text" && part.text.trim())) {
    parts.push({ type: "text", text: "请阅读并处理我附加的文件。" });
  }
  return parts;
}
