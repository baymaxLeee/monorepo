export const ATTACHMENT_ROOT = "/workspace/sources/attachments/";

const WORKSPACE_ROOT = "/workspace/";
const MAX_COMPONENT_BYTES = 255;

export function workspaceFilename(filename: string): string | null {
  const normalized = filename.normalize("NFC");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.includes("/") ||
    normalized.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(normalized) ||
    Buffer.byteLength(normalized, "utf8") > MAX_COMPONENT_BYTES
  ) {
    return null;
  }
  return normalized;
}

export function isValidWorkspacePath(path: string): boolean {
  return (
    path.startsWith(WORKSPACE_ROOT) &&
    path
      .slice(WORKSPACE_ROOT.length)
      .split("/")
      .every((part) => workspaceFilename(part) === part)
  );
}
