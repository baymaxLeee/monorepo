import type { FileUIPart } from "ai";

const WINDOWS_ABSOLUTE_PATH = /^[a-z]:[\\/]/i;

export function workspaceFileDisplayPath(workspaceRoot: string | undefined, workspacePath: string): string {
  if (
    !workspaceRoot ||
    workspacePath.startsWith("/") ||
    workspacePath.startsWith("\\\\") ||
    WINDOWS_ABSOLUTE_PATH.test(workspacePath)
  ) {
    return workspacePath;
  }

  const separator = workspaceRoot.includes("\\") ? "\\" : "/";
  const root = workspaceRoot.replace(/[\\/]+$/, "");
  const relativePath = workspacePath.replace(/^\.[\\/]/, "").replaceAll(separator === "\\" ? "/" : "\\", separator);
  return `${root}${separator}${relativePath}`;
}

export function workspaceFileRef(part: FileUIPart): string | undefined {
  const ref = part.providerMetadata?.desktop?.ref;
  if (typeof ref === "string" && ref) return ref;
  if (!part.url.startsWith("file:")) return undefined;
  try {
    const url = new URL(part.url);
    if (url.hostname && url.hostname !== "localhost") return undefined;
    const path = decodeURIComponent(url.pathname);
    return /^\/[a-z]:\//iu.test(path) ? path.slice(1) : path;
  } catch {
    return undefined;
  }
}
