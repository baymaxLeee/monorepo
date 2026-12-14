import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import manifest from "../package.json" with { type: "json" };

if (process.platform !== "darwin") throw new Error("Build the Comer CLI package on macOS");
if (process.argv.length > 3) throw new Error("Usage: just cli-package [output-directory]");
const output = process.argv[2] ? resolve(process.argv[2]) : resolve(import.meta.dirname, "../release");
const staging = await mkdtemp(join(tmpdir(), "comer-cli-package-"));
try {
  execFileSync(process.execPath, [join(import.meta.dirname, "build.mjs"), join(staging, "dist")], { stdio: "inherit" });
  // The standalone bundle includes Node, the supervisor and all workspace dependencies.
  const { name, version, bin } = manifest;
  await writeFile(
    join(staging, "package.json"),
    JSON.stringify({ name, version, bin, os: [process.platform], cpu: [process.arch] }),
  );
  await mkdir(output, { recursive: true });
  execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--pack-destination", output], {
    cwd: staging,
    stdio: "inherit",
  });
} finally {
  await rm(staging, { recursive: true, force: true });
}
