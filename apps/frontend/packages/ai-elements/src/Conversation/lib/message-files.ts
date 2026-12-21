import type { ChatUIDataTypes, ChatUIMessage } from "./chat-message";
import { filenameLocation, markdownFileReferences, type MarkdownFileReference } from "./markdown-file-references";

export type MessageFile = ChatUIDataTypes["file"] & { partIndex: number };

export function indexMessageFiles(parts: ChatUIMessage["parts"]) {
  const items: MessageFile[] = [];
  const paths = new Map<string, MessageFile | null>();
  const names = new Map<string, MessageFile | null>();
  parts.forEach((part, partIndex) => {
    if (part.type !== "data-file") return;
    const file = { ...part.data, partIndex };
    items.push(file);
    const path = file.workspace_path;
    // Remember withdrawn paths to block the unregistered local-link opener.
    paths.set(path, file.deleted || paths.has(path) ? null : file);
    if (!file.deleted) names.set(file.filename, names.has(file.filename) ? null : file);
  });
  return { items, paths, names };
}

export type MessageFiles = ReturnType<typeof indexMessageFiles>;

// Decode link destinations once, before any URL parser can collapse traversal
// or drop an authority. Inline code already contains the literal filename.
function filePath({ kind, value }: MarkdownFileReference) {
  if (kind !== "code" && /[?#]|%2f|%5c/iu.test(value)) return;
  let path: string;
  try {
    path = kind === "code" ? value : decodeURIComponent(value);
  } catch {
    return;
  }
  if (/[\\\p{Cc}]/iu.test(path) || (/^[a-z][a-z\d+.-]*:/iu.test(path) && !filenameLocation.test(path))) return;
  const segments = path.replace(/^(?:\.\/|\/)/u, "").split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return;
  return path;
}

export function resolveFileReference(ref: MarkdownFileReference, files?: MessageFiles, workspaceRoot?: string) {
  if (!files?.items.length && ref.kind !== "link") return;
  const path = filePath(ref);
  if (!path) return;
  const prefix = workspaceRoot && `${workspaceRoot.replace(/\/+$/u, "")}/`;
  const key = path.replace(/^\.\//u, "");
  const byName = !path.includes("/");
  function lookup(value: string) {
    if (!files) return;
    if (byName) return files.names.get(value);
    const { paths } = files;
    const exact = paths.get(value);
    if (!prefix) return exact;
    const alternate = value.startsWith("/")
      ? value.startsWith(prefix)
        ? value.slice(prefix.length)
        : undefined
      : prefix + value;
    if (!alternate || !paths.has(alternate)) return exact;
    return paths.has(value) ? null : paths.get(alternate);
  }
  const exact = lookup(key);
  if (exact) return { file: exact };
  if (exact === null || ref.kind !== "link") return;

  // Allow source locations only after ruling out a literal filename or a collision.
  const location = path.match(/:\d+(?::\d+)?$/u)?.[0] ?? "";
  if (location) {
    const file = lookup(key.slice(0, -location.length));
    if (file) return { file };
    if (file === null) return;
  }

  // Shell output can lack a publication. Only explicit local links can use the workspace opener.
  if (!ref.value.startsWith("./") && !(prefix && ref.value.startsWith("/") && path.startsWith(prefix))) return;
  const target = path.slice(0, path.length - location.length).replace(/^\.\//u, "");
  const filename = target.split("/").at(-1);
  if (!filename || filename === "." || filename === "..") return;
  return { target, filename, location };
}

// Only a settled answer needs a second pass. Its other Markdown rows can
// be offscreen, and references in earlier progress do not count here.
export function unreferencedFiles(parts: ChatUIMessage["parts"], files: MessageFiles, workspaceRoot?: string) {
  const remaining = new Set(files.items.filter((file) => !file.deleted));
  for (const part of parts) {
    if (part.type !== "text") continue;
    for (const ref of markdownFileReferences(part.text)) {
      const match = resolveFileReference(ref, files, workspaceRoot);
      if (match?.file) remaining.delete(match.file);
      if (!remaining.size) return [];
    }
  }
  return [...remaining];
}
