import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import electron from "electron";

import manifest from "../package.json" with { type: "json" };
import { buildDesktop } from "./build.mjs";
import { createDevelopmentElectronBundle } from "./development-bundle.mjs";

if (process.argv.length > 2) throw new Error("Usage: just app");
await buildDesktop();
const root = fileURLToPath(new URL("..", import.meta.url));
const bundleIdentifier = "com.comer.desktop";
const cacheKey = createHash("sha256")
  .update([electron, bundleIdentifier, manifest.productName, manifest.version, process.arch].join("\0"))
  .digest("hex")
  .slice(0, 16);
const executable =
  process.platform === "darwin"
    ? await createDevelopmentElectronBundle({
        electronExecutable: electron,
        productName: manifest.productName,
        bundleIdentifier,
        cacheDirectory: path.join(tmpdir(), "comer-desktop-development", cacheKey),
      })
    : electron;
const [launcher, ...args] =
  process.platform === "darwin"
    ? ["/usr/bin/swift", path.join(root, "scripts/launch.swift"), path.resolve(executable, "../../.."), root]
    : [executable, root];
const child = spawn(launcher, args, {
  stdio: "inherit",
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, NODE_OPTIONS: undefined },
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
