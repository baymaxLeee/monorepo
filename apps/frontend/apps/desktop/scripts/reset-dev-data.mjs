import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";

import { resolveRuntimeHome, scopedSessionDirectory } from "../electron/runtime-home.ts";
import manifest from "../package.json" with { type: "json" };

const home = homedir();
const runtime = resolveRuntimeHome();
const config =
  process.platform === "darwin"
    ? join(home, "Library/Application Support")
    : process.env.XDG_CONFIG_HOME || join(home, ".config");
if (!isAbsolute(config)) throw new Error("Desktop configuration directory must be absolute");
const profile = join(config, manifest.productName || manifest.name);
function hasStaleLocalOwner(lock) {
  const owner = /^(.*)-([1-9][0-9]*)$/.exec(readlinkSync(lock));
  if (!owner || owner[1] !== hostname()) return false;
  try {
    process.kill(Number(owner[2]), 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

const lock = join(profile, "SingletonLock");
const stat = lstatSync(lock, { throwIfNoEntry: false });
if (stat && !(stat.isSymbolicLink() && hasStaleLocalOwner(lock))) {
  throw new Error(`Quit Desktop before resetting its profile: ${profile}`);
}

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
