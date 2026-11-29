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
