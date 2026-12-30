import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { protectedMetadataNames, type SandboxFileSystem } from "@repo/runtime-core";

import basePolicy from "../../native/seatbelt/seatbelt_base_policy.sbpl?raw";
import networkPolicy from "../../native/seatbelt/seatbelt_network_policy.sbpl?raw";
import preferencesPolicy from "../../native/seatbelt/seatbelt_preferences_policy.sbpl?raw";
import platformDefaults from "../../native/seatbelt/seatbelt_read_only_platform_defaults.sbpl?raw";
import { within } from "./path";
function quote(value: string): string {
  if (/[\x00-\x1f]/.test(value)) throw new Error("目录包含不支持的控制字符");
  return JSON.stringify(value);
}

// Only the trusted top-level alias may expand. Preserve missing descendants.
async function normalizeWritableRootForSandbox(root: string) {
  if (!isAbsolute(root) || root !== resolve(root)) throw new Error("Invalid writable root");
  let path = "/";
  let directory = true;
  for (const name of root.split("/").filter(Boolean)) {
    const top = path === "/";
    path = join(path, name);
    const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (metadata?.isSymbolicLink()) {
      if (!top) throw new Error(`Writable root contains a symlink component: ${path}`);
      path = await realpath(path);
      directory = (await lstat(path)).isDirectory();
    } else directory = !metadata || metadata.isDirectory();
  }
  return { path, match: directory ? "subpath" : "literal" };
}

async function resolvedPolicyPaths(path: string): Promise<string[]> {
  try {
    const physical = await realpath(path);
    return physical === path ? [path] : [path, physical];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) return [path];
    const ancestors = await resolvedPolicyPaths(parent);
    return ancestors.map((ancestor) => join(ancestor, basename(path)));
  }
}

async function linkedGitDirectory(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return;
  try {
    if (!(await file.stat()).isFile()) return;
    const pointer = /^gitdir\s*:\s*(.+)$/u.exec((await file.readFile("utf8")).trim());
    return pointer ? resolve(dirname(path), pointer[1].trim()) : undefined;
  } finally {
    await file.close();
  }
}

export async function seatbeltProfile(
  scratch: string,
  runtimePaths: string[],
  protectedPaths: string[],
  fileSystem: SandboxFileSystem,
  marker = "com.comer.local.test",
  attachmentRoot?: string,
  networkProxyPort?: number,
  fileWorker?: string,
  shellBins: readonly string[] = [],
): Promise<string> {
  const ownershipDenial = `${marker}.ownership-denied`;
  const protectedRules = protectedPaths.flatMap((path) => {
    const subtree = `(subpath ${quote(path)})`;
    if (attachmentRoot && within(path, attachmentRoot)) {
      return [
        `(deny file-read* (require-all ${subtree} (require-not (subpath ${quote(attachmentRoot)}))))`,
        `(deny file-write* ${subtree})`,
      ];
    }
    return [`(deny file-read* file-write* ${subtree})`];
  });
  const readPaths = [
    "/System",
    "/usr/bin",
    "/usr/lib",
    "/usr/share",
    "/bin",
    "/sbin",
    "/Library/Apple",
    "/Library/Developer/CommandLineTools",
    "/Applications/Xcode.app/Contents/Developer",
    "/private/var/db/xcode_select_link",
    "/private/var/db/dyld",
    "/private/etc/ssl",
    "/private/etc/hosts",
    "/private/etc/resolv.conf",
    "/private/etc/services",
    ...runtimePaths,
    ...(attachmentRoot ? [attachmentRoot] : []),
    scratch,
  ];
  const fileRules: string[] = [];
  const anchors = new Set<string>();
  const gitdirWriteDenials = new Set<string>();
  if (fileSystem.type === "unrestricted") fileRules.push("(allow file-read* file-write*)");
  else {
    const writable = new Map(
      await Promise.all(
        fileSystem.entries
          .filter((entry) => entry.access === "write")
          .map(async (entry) => [entry.path, await normalizeWritableRootForSandbox(entry.path)] as const),
      ),
    );
    const writableRoots = [...writable.values()].map((root) => root.path);
    for (const entry of fileSystem.entries) {
      if (entry.access === "write") {
        const { path, match } = writable.get(entry.path)!;
        fileRules.push(`(allow file-read* file-write* (${match} ${quote(path)}))`);
        continue;
      }
      const paths = await resolvedPolicyPaths(entry.path);
      if (entry.access === "read" && basename(entry.path) === ".git") {
        const pointed = await linkedGitDirectory(entry.path);
        if (pointed && !fileSystem.entries.some((candidate) => candidate.path === pointed)) {
          for (const resolved of await resolvedPolicyPaths(pointed)) {
            if (writableRoots.some((root) => within(root, resolved)) || within(scratch, resolved))
              gitdirWriteDenials.add(resolved);
          }
        }
      }
      for (const path of new Set(paths)) {
        const target = `(subpath ${quote(path)})`;
        if (entry.access === "deny") fileRules.push(`(deny file-read* file-write* ${target})`);
        else {
          fileRules.push(`(allow file-read* ${target})`);
          if (path !== "/" && (writableRoots.some((root) => within(root, path)) || within(scratch, path))) {
            fileRules.push(`(deny file-write* (literal ${quote(path)}) ${target})`);
          }
        }
        if (path !== "/") {
          for (let parent = path; writableRoots.some((root) => within(root, parent)); parent = dirname(parent)) {
            anchors.add(parent);
            if (parent === "/") break;
          }
        }
        if (entry.access === "read" && protectedMetadataNames.some((name) => name === basename(path))) {
          const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          fileRules.push(`(deny file-write* (regex #${quote(`^${escaped}(/.*)?$`)}))`);
        }
      }
    }
  }
  const fullRead =
    fileSystem.type === "unrestricted" ||
    (fileSystem.entries.some((entry) => entry.path === "/" && entry.access !== "deny") &&
      !fileSystem.entries.some((entry) => entry.access === "deny"));
  const fullWrite =
    fileSystem.type === "unrestricted" ||
    (fileSystem.entries.some((entry) => entry.path === "/" && entry.access === "write") &&
      fileSystem.entries.every((entry) => entry.access === "write"));
  return [
    basePolicy,
    ...(fullRead && !protectedPaths.length ? [preferencesPolicy] : []),
    ...(!fullRead && fileWorker ? [platformDefaults] : []),
    ...(networkProxyPort === undefined
      ? []
      : [
          networkPolicy,
          `(allow network-outbound (remote ip ${quote(`localhost:${networkProxyPort}`)}))`,
          // Apple's curl evaluates the server certificate through this native trust service.
          '(allow mach-lookup (global-name "com.apple.TrustEvaluationAgent"))',
        ]),

    `(allow mach-lookup (global-name ${quote(marker)}))`,
    `(deny mach-lookup (global-name ${quote(ownershipDenial)}))`,
    "(allow file-read-metadata)",
    '(allow file-read* (literal "/"))',
    `(allow file-read* ${readPaths.map((p) => `(subpath ${quote(p)})`).join(" ")})`,
    ...fileRules,
    '(allow file-read* file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))',
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center"))',
    ...Array.from(gitdirWriteDenials, (path) => `(deny file-write* (literal ${quote(path)}) (subpath ${quote(path)}))`),
    '(deny mach-lookup (xpc-service-name-prefix ""))',
    ...(!fullWrite || protectedPaths.length ? ["(deny system-fcntl (fcntl-command 80 110))"] : []),
    ...protectedRules,
    // Keep host files private. Shell commands can only read the staged CLI directory.
    ...shellBins.map((bin) => `(allow file-read* (subpath ${quote(bin)}))`),
    ...(fileWorker ? [`(allow file-read* (literal ${quote(fileWorker)}))`] : []),
    ...Array.from(anchors, (path) => `(deny file-write-unlink (literal ${quote(path)}))`),
  ].join("\n");
}
