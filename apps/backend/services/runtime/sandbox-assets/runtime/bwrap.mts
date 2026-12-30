import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, normalize, resolve } from "node:path/posix";

interface Mount {
  path: string;
  access: "read" | "write" | "deny";
}

interface Launch {
  fileSystem: { root: "none" | "read" | "write"; entries: Mount[] };
  restrictedNetwork: boolean;
  browser?: boolean;
  cliDirectories: string[];
  uid: number;
  gid: number;
  cwd: string;
  command: string[];
}

function within(path: string, root: string) {
  return path === root || path.startsWith(root === "/" ? root : root + "/");
}

function linkedGitDirectory(path: string) {
  if (basename(path) !== ".git" || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("git metadata changed during sandbox preparation");
    const buffer = Buffer.alloc(8192);
    const length = readSync(fd, buffer);
    if (length === buffer.length) throw new Error("git directory pointer exceeds path limit");
    const match = /^gitdir:\s*([^\r\n]+)$/.exec(buffer.toString("utf8", 0, length).trim());
    if (match) {
      const candidate = resolve(dirname(path), match[1].trim());
      if (statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) return realpathSync(candidate);
    }
  } finally {
    closeSync(fd);
  }
}

function buildArgs({ fileSystem, restrictedNetwork, browser, cliDirectories, uid, gid, cwd, command }: Launch) {
  const { root, entries } = fileSystem;
  if (!["none", "read", "write"].includes(root)) throw new Error("invalid Linux sandbox root mount");
  const mounts = new Map<string, Mount["access"]>();
  const targets = new Map<string, boolean>();
  for (const { path, access } of entries) {
    if (
      !isAbsolute(path) ||
      path === "/" ||
      path !== normalize(path) ||
      path.includes("\0") ||
      !["read", "write", "deny"].includes(access) ||
      mounts.has(path)
    ) {
      throw new Error("invalid Linux sandbox mount");
    }
    mounts.set(path, access);
  }
  const writable = entries.filter((entry) => entry.access === "write").map((entry) => entry.path);
  if (root === "write") writable.push("/");
  const underWrite = (path: string) => writable.some((base) => within(path, base));
  for (const { path, access } of entries) {
    // Keep grants and carveouts bound to the logical mount. Reject mutable
    // links even for missing leaves.
    if (access === "write") {
      for (let component = path; component !== "/"; component = dirname(component)) {
        if (lstatSync(component, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error("cannot grant a writable mount through a symlink: " + component);
      }
    } else if (underWrite(path)) {
      let first = path;
      while (!lstatSync(first, { throwIfNoEntry: false })) first = dirname(first);
      if (realpathSync(first) !== first)
        throw new Error("cannot enforce sandbox carveout through a writable symlink: " + path);
      if (access === "read") {
        let target = path;
        while (target !== first && dirname(target) !== first) target = dirname(target);
        targets.set(target, [".git", ".agents", ".aws"].includes(basename(target)));
        if (!mounts.has(target)) mounts.set(target, "read");
      } else if (first !== path) {
        throw new Error("denied sandbox path does not exist: " + path);
      }
    }
    if (access === "read") {
      const gitdir = linkedGitDirectory(path);
      if (
        gitdir &&
        underWrite(gitdir) &&
        !mounts.has(gitdir) &&
        !entries.some((entry) => entry.access === "deny" && within(gitdir, entry.path))
      )
        mounts.set(gitdir, "read");
    }
  }
  const args = [
    "/usr/bin/bwrap",
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--uid",
    String(uid),
    "--gid",
    String(gid),
    "--unshare-pid",
    "--unshare-uts",
    "--unshare-ipc",
    "--cap-drop",
    "ALL",
  ];
  if (root === "none") args.push("--tmpfs", "/");
  else args.push(root === "write" ? "--bind" : "--ro-bind", "/", "/");
  args.push("--proc", "/proc", "--dev", "/dev");
  for (const [path, access] of [...mounts].sort(([a], [b]) => a.split("/").length - b.split("/").length)) {
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info && !targets.has(path)) continue;
    if (access === "write") args.push("--bind", path, path);
    else if (access === "read") args.push("--ro-bind", path, path);
    else if (info?.isDirectory()) args.push("--perms", "000", "--tmpfs", path, "--remount-ro", path);
    else args.push("--ro-bind", "/dev/null", path);
  }
  // Hide the image cache, including from other shells in this same workspace.
  const cache = "/opt/plugin-clis";
  args.push("--tmpfs", cache);
  for (const path of cliDirectories) args.push("--ro-bind", path, path);
  args.push("--remount-ro", cache);
  if (root === "none") args.push("--remount-ro", "/");
  // Chromium and its controller require Unix sockets. Neither the runner nor the egress socket
  // may be addressable here. The entire browser profile dies with this mount namespace.
  if (browser) args.push("--tmpfs", "/run", "--tmpfs", "/tmp");
  if (restrictedNetwork) args.push("--unshare-net");
  args.push("--chdir", cwd, "--", ...command);
  return { args, targets: [...targets].map(([path, directory]) => ({ path, directory })) };
}

try {
  process.stdout.write(JSON.stringify(buildArgs(JSON.parse(readFileSync(0, "utf8")))));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : "invalid Linux sandbox launch");
  process.exitCode = 1;
}
