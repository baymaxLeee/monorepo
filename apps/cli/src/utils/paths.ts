import { homedir } from "node:os";
import { isAbsolute, join, resolve as nodeResolvePath, posix, relative, sep, win32 } from "node:path";

export function getPathComparisonKey(path: string): string {
  const pathApi = getPlatformPathApi();
  const resolvedPath = pathApi.resolve(path);
  return pathApi === win32 ? resolvedPath.toLowerCase() : resolvedPath;
}

/** `node:path` rules for the current platform, read at call time so tests can simulate Windows. */
function getPlatformPathApi(): typeof win32 {
  return process.platform === "win32" ? win32 : posix;
}

/** True when `child` is `parent` or inside it (see `getPathComparisonKey`). */
export function isPathWithin(parent: string, child: string): boolean {
  const parentKey = getPathComparisonKey(parent);
  const childKey = getPathComparisonKey(child);
  if (childKey === parentKey) return true;
  // Filesystem roots (`/`, `C:\`) already end with a separator.
  const pathSep = getPlatformPathApi().sep;
  return childKey.startsWith(parentKey.endsWith(pathSep) ? parentKey : `${parentKey}${pathSep}`);
}

/** Replace a leading home directory with `~` for display. Relative paths are returned unchanged. */
export function shortenHomePath(path: string, homeDir: string = homedir()): string {
  const pathApi = getPlatformPathApi();
  if (!homeDir || !pathApi.isAbsolute(path) || !isPathWithin(homeDir, path)) return path;
  const relativePath = pathApi.relative(homeDir, path);
  return relativePath ? `~${pathApi.sep}${relativePath}` : "~";
}

export function normalizePath(input: string): string {
  const home = homedir();
  if (input === "~") return home;
  if (input.startsWith("~/")) return join(home, input.slice(2));
  return input;
}

export function resolvePath(input: string, baseDir: string = process.cwd()): string {
  const normalized = normalizePath(input);
  const normalizedBaseDir = normalizePath(baseDir);
  return isAbsolute(normalized) ? nodeResolvePath(normalized) : nodeResolvePath(normalizedBaseDir, normalized);
}

export function getCwdRelativePath(filePath: string, cwd: string): string | undefined {
  const resolvedCwd = resolvePath(cwd);
  const resolvedPath = resolvePath(filePath, resolvedCwd);
  const relativePath = relative(resolvedCwd, resolvedPath);
  const isInsideCwd =
    relativePath === "" || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));

  return isInsideCwd ? relativePath || "." : undefined;
}

export function formatPathRelativeToCwdOrAbsolute(filePath: string, cwd: string): string {
  const absolutePath = resolvePath(filePath, cwd);
  return (getCwdRelativePath(absolutePath, cwd) ?? absolutePath).split(sep).join("/");
}
