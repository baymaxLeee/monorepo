import { chmod, copyFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildLocalApp } from "@repo/runtime-local/build";
const root = resolve(import.meta.dirname, "..");
const output = process.argv[2] ? resolve(process.argv[2]) : resolve(root, "dist");
await buildLocalApp(output, {
  cli: resolve(root, "src/cli.ts"),
  "background-client": resolve(root, "src/cli/background-client.ts"),
});
for (const [name, source] of [
  ["THIRD-PARTY-LICENSE", resolve(root, "THIRD-PARTY-LICENSE")],
  ["lovely-mermaid-LICENSE", fileURLToPath(new URL("../LICENSE", import.meta.resolve("lovely-mermaid")))],
  ["diff-LICENSE", fileURLToPath(new URL("../LICENSE", import.meta.resolve("diff")))],
  ["highlight.js-LICENSE", fileURLToPath(new URL("../LICENSE", import.meta.resolve("highlight.js")))],
])
  await copyFile(source, join(output, name));
// The terminal library resolves this native addon relative to process.execPath in a standalone build.
if (process.platform === "darwin") {
  const tui = resolve(dirname(fileURLToPath(import.meta.resolve("#tui"))), "..");
  const native = join("native", "darwin", "prebuilds", "darwin-" + process.arch, "darwin-platform.node");
  const target = join(output, native);
  await mkdir(dirname(target), { recursive: true });
  const staging = target + "." + process.pid;
  try {
    await copyFile(join(tui, native), staging);
    await rename(staging, target);
  } finally {
    await rm(staging, { force: true });
  }
}
const entry = resolve(output, "comer");
await writeFile(
  entry,
  `#!/bin/sh
entry=$(/usr/bin/readlink -f "$0") || exit 1
dir=\${entry%/*}
exec "$dir/node" "$dir/cli.cjs" "$@"
`,
);
await chmod(entry, 0o755);
