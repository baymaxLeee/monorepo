import { chmod, copyFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildLocalApp } from "@repo/local-agent-runtime/build";
const root = resolve(import.meta.dirname, "..");
const output = process.argv[2] ? resolve(process.argv[2]) : resolve(root, "dist");
await buildLocalApp(output, {
  cli: resolve(root, "src/main.ts"),
});
const highlighter = createRequire(import.meta.resolve("lowlight"));
for (const [name, source] of [
  ["THIRD-PARTY-LICENSE", resolve(root, "THIRD-PARTY-LICENSE")],
  ["lovely-mermaid-LICENSE", fileURLToPath(new URL("../LICENSE", import.meta.resolve("lovely-mermaid")))],
  ["diff-LICENSE", fileURLToPath(new URL("../LICENSE", import.meta.resolve("diff")))],
  ["lowlight-LICENSE", fileURLToPath(new URL("license", import.meta.resolve("lowlight")))],
  ["highlight.js-LICENSE", resolve(dirname(highlighter.resolve("highlight.js")), "../LICENSE")],
  ["devlop-LICENSE", resolve(dirname(highlighter.resolve("devlop")), "../license")],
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
const entry = resolve(output, "baymax");
await writeFile(
  entry,
  `#!/bin/sh
entry=$(/usr/bin/readlink -f "$0") || exit 1
dir=\${entry%/*}
exec "$dir/node" "$dir/cli.cjs" "$@"
`,
);
await chmod(entry, 0o755);
