import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_FILE_PARTS, referenceAttachment } from "@repo/local-agent-runtime/attachments";
import type { LocalUserMessagePart } from "@repo/local-agent-runtime/bridge";
import type { LocalClient } from "@repo/local-agent-runtime/client";

export type DraftPart = { type: "text"; text: string } | { type: "file"; path: string };

// Terminal drops are path strings. Decode Finder quoting without shell expansion.
const words = /(?:^|(?<=\s))(@?)("(?:[^"\\]|\\.)*"|'[^']*'|(?:\\.|[^\s"'\\])+)(?=\s|$)/gu;

function filePath(raw: string) {
  const word = raw.startsWith("'") ? raw.slice(1, -1) : raw.replace(/^"|"$/g, "").replace(/\\(.)/gu, "$1");
  if (word.startsWith("file://")) return fileURLToPath(word);
  if (word.startsWith("~/")) return resolve(homedir(), word.slice(2));
  if (/^(?:\.{1,2}\/|\/)/u.test(word)) return resolve(word);
  return undefined;
}

// Keep the draft editable and self-contained, including after undo or history recall.
function fileToken(path: string) {
  const local = relative(process.cwd(), path);
  const candidates = [path, local.startsWith("../") ? local : "./" + local];
  if (path.startsWith(homedir() + "/")) candidates.push("~" + path.slice(homedir().length));
  const shortest = candidates.reduce((a, b) => (a.length < b.length ? a : b));
  return "@" + (/[\s"'\\]/u.test(shortest) ? JSON.stringify(shortest) : shortest);
}

// Mark only a paste made entirely of files. A path mentioned in prose stays literal.
export function pastedText(value: string, before: string, after: string) {
  const raw = value.trim();
  if (!/^["']?(?:\/|~\/|file:\/\/)/u.test(raw)) return value;
  const files: string[] = [];
  try {
    if (raw.startsWith("/") && /\s/.test(raw) && lstatSync(raw, { throwIfNoEntry: false })?.isFile()) {
      files.push(fileToken(raw));
    } else {
      let end = 0;
      for (const match of raw.matchAll(words)) {
        if (match[1] || raw.slice(end, match.index).trim()) return value;
        const path = filePath(match[2]!);
        if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return value;
        files.push(fileToken(path));
        end = match.index + match[0].length;
      }
      if (end !== raw.length) return value;
    }
  } catch {
    return value;
  }
  return (before && !/\s$/.test(before) ? " " : "") + files.join(" ") + (!/^\s/.test(after) ? " " : "");
}

export function draftParts(text: string): DraftPart[] {
  const parts: DraftPart[] = [];
  let start = 0,
    files = 0;
  for (const match of text.matchAll(words)) {
    if (!match[1]) continue;
    const path = filePath(match[2]!);
    if (!path) continue;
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
