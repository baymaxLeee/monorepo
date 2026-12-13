import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { holdRuntimeDirectory, resolveRuntimeHome, scopedSessionDirectory } from "@repo/local-agent-runtime/home";

import manifest from "../package.json" with { type: "json" };

const home = homedir();
const runtime = resolveRuntimeHome();
const config =
  process.platform === "darwin"
    ? join(home, "Library/Application Support")
    : process.env.XDG_CONFIG_HOME || join(home, ".config");
if (!isAbsolute(config)) throw new Error("Desktop configuration directory must be absolute");
const profile = join(config, manifest.productName || manifest.name);
function hasExitedOwner(lock) {
  const owner = /^(.*)-([1-9][0-9]*)$/.exec(readlinkSync(lock));
  if (!owner) return false;
  try {
    process.kill(Number(owner[2]), 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

const lock = join(profile, "SingletonLock");
const stat = lstatSync(lock, { throwIfNoEntry: false });
// The dev profile is machine-local, while macOS hostnames can change with the
// active network. Treat the OS process table as the owner authority: only ESRCH
// proves a parsed Electron owner has exited. Live, inaccessible, and malformed
// owners all fail closed before any data is removed.
if (stat && !(stat.isSymbolicLink() && hasExitedOwner(lock))) {
  throw new Error(`Quit Desktop before resetting its profile: ${profile}`);
}

// Keep the same directory locked until the last deletion completes.
const release = process.platform === "darwin" && existsSync(runtime) ? holdRuntimeDirectory(runtime) : undefined;
try {
  const targets = [profile];
  if (runtime === resolveRuntimeHome({})) {
    targets.push(runtime);
  } else {
    // A custom home may also contain user files. Only identity directories belong to Desktop.
    const sessions = join(runtime, "sessions");
    if (existsSync(sessions)) {
      if (!lstatSync(sessions).isDirectory()) throw new Error(`Expected a sessions directory: ${sessions}`);
      for (const name of readdirSync(sessions)) {
        if (/^[a-f0-9]{64}$/.test(name)) targets.push(scopedSessionDirectory(runtime, name));
      }
    }
  }

  for (const target of targets) {
    console.log(`→ deleting local Desktop data: ${target}`);
    rmSync(target, { recursive: true, force: true });
  }
} finally {
  release?.();
}
